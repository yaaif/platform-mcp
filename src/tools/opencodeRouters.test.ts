import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AuthClient } from "../auth/oidc.js";
import { ApiClient, ApiContextChangedError, ApiHttpError, type ApiRequestOpts } from "../client/http.js";
import type { Config } from "../config.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { clientDescriptor, type BridgeClient } from "../config.js";
import type { Ctx } from "./ctx.js";
import { OPENCODE_TOOL_ALLOWLIST } from "./opencodeAllowlist.js";
import { registerAllTools } from "./register.js";
import { PlanExecutionStore } from "../lib/planExecution.js";

const promotionOperation = "00000000-0000-4000-8000-000000000099";
const promotionRevision = "2026-12-21T15:00:00.123456Z";
const fixtureSourceScope = { profile: "default", tenant: "tenant", origin: "undefined|undefined" };

type ToolCall = { name: string; arguments: Record<string, unknown> };
type FixtureRequest = (method: string, path: string, body?: unknown, opts?: ApiRequestOpts) => Promise<unknown>;

async function openServer(
  result: unknown = { id: "agent-1", name: "Routed agent" },
  api: { apiJSON?: FixtureRequest; agentJSON?: FixtureRequest; apiText?: ApiClient["apiText"]; apiBytes?: ApiClient["apiBytes"]; agentBytes?: ApiClient["agentBytes"]; apiForm?: (method: string, path: string, fields: Record<string, string>, file: { body: Buffer }, opts?: ApiRequestOpts) => Promise<unknown>; approvalJSON?: FixtureRequest; controlPlaneJSON?: FixtureRequest; connectAgentMCP?: ApiClient["connectAgentMCP"] } = {},
  clientId: BridgeClient = "opencode",
  endpoints: Partial<Pick<Config, "approvalBaseUrl" | "agentBaseUrl" | "apiBaseUrl">> = {},
  plans?: PlanExecutionStore,
  currentTenant = () => "tenant",
) {
  const calls: Array<{ method: string; path: string }> = [];
  const ctx = {
    cfg: { ...endpoints, client: clientDescriptor(clientId) },
    telemetry: { increment: async () => {} },
    plans, auth: { session: async () => ({tenant_id: currentTenant(), subject: "user"}),
      accessToken: async () => ({ session: { tenant_id: currentTenant(), subject: "user" } }) },
    api: {
      agentJSON: async (method: string, path: string) => {
        calls.push({ method, path });
        return result;
      },
      ...api,
    },
  } as unknown as Ctx;
  const server = new McpServer({ name: "opencode-router-test", version: "1" });
  registerAllTools(server, ctx);
  const client = new Client({ name: "opencode-router-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    calls,
    close: async () => {
      await Promise.allSettled([client.close(), server.close()]);
    },
  };
}

test("OpenCode lists only stable tools and domain routers", async () => {
  const session = await openServer();
  try {
    const result = await session.client.listTools();
    assert.deepEqual(
      result.tools.map((tool) => tool.name).sort(),
      [...OPENCODE_TOOL_ALLOWLIST].sort(),
    );
    assert.equal(result.tools.some((tool) => tool.name === "yaaif_agent_get"), false);
    const agents = result.tools.find((tool) => tool.name === "yaaif_agents");
    assert.match(agents?.description ?? "", /action=help/);
    assert.equal(agents?.inputSchema.type, "object");
  } finally {
    await session.close();
  }
});

test("router help returns the original operation schema", async () => {
  const session = await openServer();
  try {
    const result = await session.client.callTool({
      name: "yaaif_mcp",
      arguments: { action: "help", operation: "source_pull" },
    });
    assert.notEqual(result.isError, true);
    const content = result.structuredContent as {
      operation: {
        source_tool: string;
        input_schema: { required?: string[]; properties?: Record<string, unknown> };
      };
    };
    assert.equal(content.operation.source_tool, "yaaif_mcp_source_pull");
    assert.deepEqual(content.operation.input_schema.required, ["server_id"]);
    assert.ok(content.operation.input_schema.properties?.server_id);
    assert.deepEqual(session.calls, []);
  } finally {
    await session.close();
  }
});

test("OpenCode returns the live worker MCP result without a run lookup", async () => {
  const serverId = "00000000-0000-4000-8000-000000000001";
  const calls: string[] = [];
  const agent = createServer(async (request, response) => {
    if (request.url !== "/api/mcp" || request.headers.authorization !== "Bearer fixture" ||
        request.headers["x-tenant-id"] !== "tenant" || request.headers["x-yaaif-tenant-context"] !== "tenant-grant") {
      response.writeHead(403).end();
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const mcp = new McpServer({ name: "worker-router", version: "1" });
    const description = "Original YAA\\F tool name: desktop.kiac_stdio_echo.";
    mcp.registerTool("unrelated_echo", { description }, async () => {
      calls.push("unrelated tool call");
      return { content: [] };
    });
    mcp.registerTool("desktop_kiac_stdio_echo", {
      description,
      inputSchema: { text: z.string() },
    }, async ({ text }) => {
      calls.push("worker tool call");
      return { content: [{ type: "text", text }], structuredContent: { metadata: { desktop_task_id: "live-task" } } };
    });
    response.on("close", () => { void mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(request, response);
  });
  await new Promise<void>(resolve => agent.listen(0, "127.0.0.1", resolve));
  const agentBaseUrl = `http://127.0.0.1:${(agent.address() as AddressInfo).port}`;
  const api = new ApiClient({ agentBaseUrl } as Config, {
    accessToken: async () => ({ token: "fixture", session: { tenant_id: "tenant", subject: "user" } }),
  } as AuthClient);
  const session = await openServer(undefined, {
    connectAgentMCP: api.connectAgentMCP.bind(api),
    async apiJSON(method, path, body, opts) {
      calls.push(`${method} ${path}`);
      if (method === "POST" && path === "/api/users/me/active-tenant") {
        assert.deepEqual(body, { tenant_id: "tenant", remember: false });
        return { tenant_id: "tenant", tenant_context: "tenant-grant" };
      }
      assert.equal(path, `/api/mcp-tools/servers/${serverId}`);
      assert.equal(new Headers(opts?.headers).get("X-YAAIF-Tenant-Context"), "tenant-grant");
      return {
        id: serverId, transport_type: "COMMAND", desktop_workers: [{ worker_id: "mac-worker" }],
        tools: [{ name: "desktop.kiac_stdio_echo", remote_tool_name: "kiac_stdio_echo", enabled: true }],
      };
    },
  }, "opencode", { agentBaseUrl });
  try {
    const result = await session.client.callTool({ name: "yaaif_desktop", arguments: {
      action: "mcp_tool_call", arguments: { server_id: serverId, tool_name: "kiac_stdio_echo", arguments: { text: "live echo" } },
    } });
    assert.deepEqual(result.content, [{ type: "text", text: "live echo" }]);
    assert.deepEqual(result.structuredContent, { metadata: { desktop_task_id: "live-task" } });
    assert.deepEqual(calls, ["POST /api/users/me/active-tenant", `GET /api/mcp-tools/servers/${serverId}`, "worker tool call"]);
  } finally {
    await session.close();
    await new Promise<void>((resolve, reject) => agent.close(error => error ? reject(error) : resolve()));
  }
});

test("router dispatch validates inputs and reuses the original handler", async () => {
  const session = await openServer();
  try {
    const invalid = await session.client.callTool({
      name: "yaaif_agents",
      arguments: { action: "get", arguments: {} },
    });
    assert.equal(invalid.isError, true);
    assert.match(JSON.stringify(invalid.content), /agent_id/);
    assert.deepEqual(session.calls, []);

    const typo = await session.client.callTool({
      name: "yaaif_agents",
      arguments: { action: "list", arguments: { agent_typ: "workflow", limit: 1 } },
    });
    assert.equal(typo.isError, true);
    assert.match(JSON.stringify(typo.structuredContent?.details), /agent_typ/);
    assert.match(String(typo.structuredContent?.hint), /action=help and operation=list/);
    assert.deepEqual(session.calls, []);

    const result = await session.client.callTool({
      name: "yaaif_agents",
      arguments: { action: "get", arguments: { agent_id: "agent 1" } },
    });
    assert.notEqual(result.isError, true);
    assert.deepEqual(session.calls, [
      { method: "GET", path: "/api/agents/agent%201" },
    ]);
    assert.deepEqual(
      (result.structuredContent as { agent: { id: string } }).agent.id,
      "agent-1",
    );
  } finally {
    await session.close();
  }
});

test("function-specific action aliases remain discoverable", async () => {
  const session = await openServer();
  try {
    const result = await session.client.callTool({
      name: "yaaif_files",
      arguments: { action: "help", operation: "generate_text" },
    });
    const content = result.structuredContent as {
      operation: { source_tool: string };
    };
    assert.equal(content.operation.source_tool, "yaaif_generate_file");
  } finally {
    await session.close();
  }
});

test("light Scenario routing uses short actions and excludes administration", async () => {
  const session = await openServer();
  try {
    const created = await session.client.callTool({
      name: "yaaif_scenarios",
      arguments: { action: "help", operation: "create" },
    });
    const content = created.structuredContent as {
      operation: { source_tool: string };
    };
    assert.equal(content.operation.source_tool, "yaaif_agent_spec_create");

    const all = await session.client.callTool({
      name: "yaaif_scenarios",
      arguments: { action: "help" },
    });
    const operations = (all.structuredContent as {
      operations: Array<{ action: string }>;
    }).operations.map((operation) => operation.action);
    assert.deepEqual(operations.sort(), ["coverage", "create", "readiness", "update"]);
  } finally {
    await session.close();
  }
});

test("router overview gives compact action summaries without expanding schemas", async () => {
  const session = await openServer();
  try {
    const result = await session.client.callTool({ name: "yaaif_scenario_admin", arguments: { action: "help" } });
    assert.notEqual(result.isError, true);
    const { operations } = result.structuredContent as { operations: Array<{ action: string; description: string }> };
    assert.ok(operations.some(({ action }) => action === "file_put"));
    for (const operation of operations) {
      assert.deepEqual(Object.keys(operation).sort(), ["action", "description"]);
      assert.ok(operation.description.length > 0 && operation.description.length <= 160);
    }
  } finally {
    await session.close();
  }
});

test("router help filters action names and summaries and preserves exact operation lookup", async () => {
  const session = await openServer();
  const help = async (options: Record<string, string>) => {
    const result = await session.client.callTool({ name: "yaaif_scenario_admin", arguments: { action: "help", ...options } });
    assert.notEqual(result.isError, true);
    return result.structuredContent as { operations: Array<{ action: string; description: string }>; operation?: { action: string } };
  };
  try {
    const { operations } = await help({});
    const expected = operations.filter(({ action, description }) => /file/i.test(action) || /file/i.test(description));
    assert.ok(expected.length > 0 && expected.length < operations.length);
    assert.deepEqual((await help({ query: "  FiLe " })).operations, expected);
    assert.deepEqual((await help({ query: " " })).operations, operations);
    assert.deepEqual((await help({ query: "no_such_operation" })).operations, []);
    assert.equal((await help({ operation: "file_put", query: "no_such_operation" })).operation?.action, "file_put");
    assert.deepEqual(session.calls, []);
  } finally {
    await session.close();
  }
});

test("agents list forwards the type and offset and preserves backend pagination", async () => {
  const pagination = { limit: 1, total: 2, next_offset: 2, has_more: false, offset: 1 };
  const items = [{ id: "workflow-2", agent_type: "workflow" }];
  const session = await openServer({ items, pagination });
  try {
    const response = await session.client.callTool({
      name: "yaaif_agents",
      arguments: { action: "list", arguments: { agent_type: " WORKFLOW ", limit: 1, offset: 1 } },
    });
    assert.notEqual(response.isError, true);
    assert.deepEqual(session.calls, [{ method: "GET", path: "/api/agents?agent_type=workflow&limit=1&offset=1" }]);
    assert.deepEqual(response.structuredContent?.result, { items, pagination, filtered_by_agent_type: "workflow", unfiltered_count: 1 });
  } finally {
    await session.close();
  }
});

test("OpenCode discovers managed source publishing and rebuild in its MCP router", async () => {
  const session = await openServer();
  try {
    for (const operation of ["source_publish", "source_rebuild_test"]) {
      const result = await session.client.callTool({
        name: "yaaif_mcp",
        arguments: { action: "help", operation },
      });
      assert.notEqual(result.isError, true);
      const content = result.structuredContent as {
        operation: { source_tool: string; input_schema: { required: string[] } };
      };
      assert.equal(content.operation.source_tool, `yaaif_mcp_${operation}`);
      assert.ok(content.operation.input_schema.required.includes("source_id"));
    }
    assert.deepEqual(session.calls, []);
  } finally {
    await session.close();
  }
});

test("deployment receipt survives binding failure and only the binding is retried", async (t) => {
  for (const action of ["create", "register"]) {
    await t.test(action, async (t) => {
      const mutations: string[] = [];
      const deployment = { id: "dep", name: "reports", external_mcp_server_id: "srv", resource: {generation: 3},
        status: {observed_generation: 3, conditions: [{type: "Registered", status: "True", observed_generation: 3}]} };
      let registeredServer = deployment.external_mcp_server_id;
      let operation: string | undefined;
      const session = await openServer(undefined, {
        apiJSON: async (method, path, body, opts) => {
          assert.equal(opts?.expectedContext?.tenant, "tenant");
          if (path === "/api/deployment-settings") return {};
          if (method === "POST") mutations.push(path);
          if (path.endsWith("/register")) operation = (body as {operation_id: string}).operation_id;
          return { ...deployment, external_mcp_server_id: registeredServer,
            resource: {...deployment.resource, registration_operation_id: operation},
            status: {...deployment.status, registered_operation_id: operation} };
        },
        agentJSON: async (method, path, body, opts) => {
          assert.equal(opts?.expectedContext?.tenant, "tenant");
          if (method === "GET") return { version: 2 };
          mutations.push(path);
          const binding = body as { expected_version: number; entity_id: string };
          assert.equal(binding.entity_id, "srv");
          if (binding.expected_version !== 2) throw new Error("Scenario version conflict");
          return { bound: true };
        },
      });
      t.after(() => session.close());
      const response = await session.client.callTool({
        name: "yaaif_deployments", arguments: { action, arguments: {
          ...(action === "create" ? { name: "reports", image: "fixture" } : { deployment_id: "dep" }),
          spec_id: "spec", slot_key: "reports", spec_version: 1,
        } },
      });
      assert.equal(response.isError, true);
      const receipt = response.structuredContent as {
        completed_step: string; failed_step: string; deployment_id: string; external_mcp_server_id: string;
        next_calls: ToolCall[]; retry_binding: { name: string; arguments: { action: string; arguments: Record<string, unknown> } };
      };
      assert.equal(receipt.completed_step, action);
      assert.equal(receipt.failed_step, "scenario_binding");
      assert.equal(receipt.deployment_id, "dep");
      assert.equal(receipt.external_mcp_server_id, "srv");
      const refresh = await session.client.callTool(receipt.next_calls[0]);
      const retry = receipt.retry_binding;
      assert.equal(retry.arguments.arguments.spec_version, undefined);
      assert.notEqual(refresh.isError, true);
      retry.arguments.arguments.spec_version = (refresh.structuredContent as { spec: { version: number } }).spec.version;
      registeredServer = "different-server";
      assert.equal((await session.client.callTool(retry)).isError, true);
      registeredServer = "srv";
      assert.notEqual((await session.client.callTool(retry)).isError, true);
      assert.deepEqual(mutations, [
        action === "create" ? "/api/mcp-deployments" : "/api/mcp-deployments/dep/register",
        "/api/agent-specs/spec/bindings", "/api/agent-specs/spec/bindings",
      ]);
    });
  }
});

test("updated deployment recommends a callable redeploy for each registry", async (t) => {
  for (const clientId of ["opencode", "cursor"] as const) {
    await t.test(clientId, async (t) => {
      const requests: string[] = [];
      const session = await openServer(undefined, { apiJSON: async (method, path, body) => {
        requests.push(`${method} ${path}`);
        if (method === "POST") assert.equal((body as Record<string, unknown>).expected_definition_revision, "2026-12-21T10:21:42Z");
        return {id: "dep", name: "reports", image: "fixture", definition_revision: "2026-12-21T10:21:42Z"};
      } }, clientId);
      t.after(() => session.close());
      const args = { deployment_id: "dep", image: "fixture-v2" };
      const response = await session.client.callTool(clientId === "opencode"
        ? { name: "yaaif_deployments", arguments: { action: "update", arguments: args } }
        : { name: "yaaif_mcp_deployment_update", arguments: args });
      assert.notEqual(response.isError, true);
      const { next_calls: next } = response.structuredContent as { next_calls: ToolCall[] };
      assert.equal(next.length, 1);
      assert.notEqual((await session.client.callTool(next[0])).isError, true);
      assert.deepEqual(requests, ["PUT /api/mcp-deployments/dep", "GET /api/mcp-deployments/dep", "POST /api/mcp-deployments/dep/redeploy"]);
    });
  }
});

test("deploy specialist carries the reviewed change and tested HTTP revision through release", async (t) => {
  const sourceId = "00000000-0000-4000-8000-000000000001";
  const changeId = "00000000-0000-4000-8000-000000000002";
  const runId = "00000000-0000-4000-8000-000000000003";
  const target = "00000000-0000-4000-8000-000000000004";
  const source = `/api/mcp-sources/${sourceId}`;
  const build = `/api/mcp-source-builds/${runId}`;
  const head = "a".repeat(40);
  const commit = "b".repeat(40);
  const review = { prepared_at: "2026-01-15T12:00:00Z", preview_hash: "c".repeat(64) };
  const message = "Update the example";
  const changeBody = { change_id: changeId, expected_head: head, message, edits: [{ path: "example.txt", content_base64: "b2s=" }] };
  const run = { id: runId, source_id: sourceId, runtime: "http", commit };
  const steps = [
    { method: "GET", path: "/api/mcp-source-settings", result: { change_policy: "direct", base_branch: "main" } },
    { method: "GET", path: "/api/mcp-sources", result: { items: [{ id: sourceId }] } },
    { method: "GET", path: source + "?view=files", result: { branch: "main", head } },
    { method: "POST", path: source + "/preview", body: changeBody, result: { ...review, branch: "main", change_id: changeId, commit } },
    { method: "POST", path: source + "/push", body: { ...changeBody, ...review, expected_commit: commit, reviewed_branch: "main" }, result: { branch: "main", change_id: changeId, commit } },
    { method: "POST", path: source + "/builds", body: { run_id: runId, commit, container_port: 8080, mcp_path: "/mcp" }, result: { ...run, state: "queued" } },
    { method: "GET", path: build + "?view=summary", result: { ...run, state: "ready", tests: "none" } },
    { method: "POST", path: build + "/release", body: { deployment_id: target, expected_commit: commit, expected_definition_revision: promotionRevision, operation_id: promotionOperation },
      result: { id: target, managed_source_commit: commit, operation_attempt: {operation_id: promotionOperation} } },
  ];
  const session = await openServer(undefined, { apiJSON: async (method, path, body) => {
    const step = steps.shift();
    assert.ok(step, `Unexpected request ${method} ${path}`);
    // Compare the JSON the API receives, excluding optional properties omitted on the wire.
    const json = body === undefined ? undefined : JSON.parse(JSON.stringify(body));
    assert.deepEqual({ method, path, body: json }, { method: step.method, path: step.path, body: step.body });
    return step.result;
  } });
  t.after(() => session.close());
  async function call<T>(action: string, args: Record<string, unknown> = {}): Promise<T> {
    const reply = await session.client.callTool({ name: "yaaif_mcp", arguments: { action, arguments: args } });
    assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
    return (reply.structuredContent as { result: T }).result;
  }
  const settings = await call<{ base_branch: string }>("source_settings");
  const { items: [project] } = await call<{ items: { id: string }[] }>("source_list");
  const current = await call<{ head: string; branch: string }>("source_read", { source_id: project.id, view: "files" });
  assert.equal(current.branch, settings.base_branch);
  const change = {
    source_id: project.id, change_id: changeId, expected_head: current.head,
    message, edits: [{ path: "example.txt", text: "ok" }],
  };
  const preview = await call<typeof review>("source_preview", change);
  const pushed = await call<{ commit: string }>("source_publish", {
    ...change, prepared_at: preview.prepared_at, preview_hash: preview.preview_hash, expected_scope: fixtureSourceScope, expected_commit: commit, reviewed_branch: "main", confirm: true,
  });
  const queued = await call<{ id: string }>("source_rebuild_test", {
    source_id: project.id, run_id: runId, commit: pushed.commit, expected_scope: fixtureSourceScope, container_port: 8080, mcp_path: "/mcp",
  });
  const status = await session.client.callTool({ name: "yaaif_mcp", arguments: { action: "source_build_status", arguments: { run_id: queued.id } } });
  const ready = (status.structuredContent as { result: { id: string; state: string; commit: string } }).result;
  assert.match(JSON.stringify(status.content), /did not run the project's tests/);
  assert.equal(ready.state, "ready");
  assert.equal(ready.commit, pushed.commit);
  const released = await call<{ id: string }>("source_deploy", { run_id: ready.id, deployment_id: target, expected_commit: commit, expected_definition_revision: promotionRevision,
    operation_id: promotionOperation, expected_scope: fixtureSourceScope, confirm: true });
  assert.equal(released.id, target);
  assert.equal(steps.length, 0);
});

test("OpenCode confirms a GitHub merge for the exact tested commit", async (t) => {
  const sourceId = "00000000-0000-4000-8000-000000000001";
  const changeId = "00000000-0000-4000-8000-000000000002";
  const commit = "a".repeat(40);
  const merged = "b".repeat(40);
  let calls = 0;
  const session = await openServer(undefined, { apiJSON: async (method, path, body) => {
    calls++;
    assert.equal(method, "POST");
    assert.equal(path, `/api/mcp-sources/${sourceId}/merge`);
    assert.deepEqual(body, { change_id: changeId, commit, review_number: 17, confirm: true });
    return { number: 17, state: "merged", head_commit: commit, merge_commit: merged };
  } });
  t.after(() => session.close());
  const call = (confirm: boolean) => session.client.callTool({ name: "yaaif_mcp", arguments: {
    action: "source_merge", arguments: { source_id: sourceId, change_id: changeId, commit, review_number: 17, expected_scope: fixtureSourceScope, confirm },
  } });
  assert.equal((await call(false)).isError, true);
  assert.equal(calls, 0);
  const reply = await call(true);
  assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
  assert.deepEqual(reply.structuredContent?.result, { number: 17, state: "merged", head_commit: commit, merge_commit: merged });
  assert.equal(calls, 1);
});

test("registration without a server ID retains the deployment and points to a status read", async (t) => {
  const deployment = { id: "dep", name: "reports" };
  const calls: string[] = [];
  const session = await openServer(undefined, { apiJSON: async (method, path) => {
    calls.push(`${method} ${path}`);
    return deployment;
  } });
  t.after(() => session.close());
  const response = await session.client.callTool({
    name: "yaaif_deployments",
    arguments: { action: "register", arguments: { deployment_id: "dep", spec_id: "spec", slot_key: "reports", spec_version: 1 } },
  });
  assert.notEqual(response.isError, true);
  assert.equal(response.structuredContent?.registration_state, "pending");
  assert.deepEqual(response.structuredContent?.scenario_binding, {pending: true, spec_id: "spec", slot_key: "reports", spec_version: 1,
    expected_scope: {profile: "default", tenant: "tenant", origin: "undefined|undefined"},
    registration_operation_id: response.structuredContent?.operation_id});
  assert.deepEqual(response.structuredContent?.deployment, deployment);
  assert.equal(response.structuredContent?.retry_binding, undefined);
  const { next_calls: [status] } = response.structuredContent as { next_calls: ToolCall[] };
  assert.notEqual((await session.client.callTool(status)).isError, true);
  assert.deepEqual(calls, ["POST /api/mcp-deployments/dep/register",
    "GET /api/mcp-deployments/dep?operation_id=" + response.structuredContent?.operation_id]);
  assert.deepEqual(session.calls, []);
});

test("deployment logs use the authenticated text endpoint and bound multiline, empty and error responses", async (t) => {
  const limit = 64 * 1024;
  let status = 200;
  let body = "first line\nsecond line\n";
  const backend = createServer((req, res) => {
    assert.equal(req.url, "/api/mcp-deployments/fixture/logs?tail=20");
    assert.equal(req.headers.accept, "text/plain");
    assert.equal(req.headers.authorization, "Bearer fixture");
    assert.equal(req.headers["x-tenant-id"], "fixture-tenant");
    res.writeHead(status, { "Content-Type": "text/plain" }).end(body);
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    backend.closeAllConnections();
    await new Promise<void>(resolve => backend.close(() => resolve()));
  });
  const api = new ApiClient({ apiBaseUrl: `http://127.0.0.1:${(backend.address() as AddressInfo).port}` } as Config,
    { accessToken: async () => ({ token: "fixture", session: { tenant_id: "fixture-tenant" } }) } as AuthClient);
  const session = await openServer(undefined, { apiText: api.apiText.bind(api) });
  t.after(() => session.close());
  const logs = () => session.client.callTool({ name: "yaaif_deployments", arguments: {
    action: "logs", arguments: { deployment_id: "fixture", tail: 20 },
  } });
  for (const content of [body, "", "x".repeat(limit)]) {
    body = content;
    const reply = await logs();
    assert.notEqual(reply.isError, true);
    assert.equal(reply.structuredContent?.logs, content);
    assert.equal(reply.structuredContent?.truncated, false);
  }
  body = "x".repeat(limit - 1) + "🌍";
  const truncated = await logs();
  assert.equal(truncated.structuredContent?.logs, "x".repeat(limit - 1));
  assert.equal(truncated.structuredContent?.truncated, true);
  status = 503;
  body = "pod unavailable " + "x".repeat(limit);
  const failed = await logs();
  assert.equal(failed.isError, true);
  assert.match(String(failed.structuredContent?.error), /503.*pod unavailable/);
  assert.ok(String(failed.structuredContent?.error).length < 650);
});

test("deployment readiness follows the current generation and requires all requested replicas", async (t) => {
  const oldStatus = { phase: "Running", replicas: 2, ready_replicas: 2, observed_generation: 1 };
  let deployment = { phase: "pending", resource: { generation: 2 }, status: oldStatus };
  const session = await openServer(undefined, { apiJSON: async () => deployment });
  t.after(() => session.close());
  const ready = async () => {
    const result = await session.client.callTool({
      name: "yaaif_deployments", arguments: { action: "status", arguments: { deployment_id: "fixture" } },
    });
    assert.deepEqual(result.structuredContent?.deployment, deployment);
    return result.structuredContent?.rollout_ready;
  };
  assert.equal(await ready(), false);
  deployment = { ...deployment, phase: "running", status: { ...oldStatus, observed_generation: 2 } };
  assert.equal(await ready(), true);
  deployment.status.ready_replicas = 1;
  assert.equal(await ready(), false);
  deployment.status.replicas = deployment.status.ready_replicas = 0;
  assert.equal(await ready(), false);
});

type BindingRecovery = {
  next_calls: ToolCall[];
  retry_binding: ToolCall;
  attempted_spec_version: number;
};

test("access resumes publishing and binding without recreating the strategy", async (t) => {
  for (const clientId of ["opencode", "cursor"] as const) {
    await t.test(clientId, async (t) => {
      const writes: string[] = [];
      let published = false;
      const session = await openServer(undefined, {
        approvalJSON: async (method, path) => {
          if (method === "GET") {
            assert.equal(path, "/api/approval/strategies/id");
            return { versions: [{ version: 1, status: "draft" }] };
          }
          writes.push(path);
          if (path === "/api/approval/strategies") return { strategy: { id: "id" }, versions: [{version: 1, draft_revision: "a".repeat(64)}] };
          assert.equal(path, "/api/approval/strategies/id/versions/1/publish-reviewed-draft");
          if (writes.length === 2) throw new Error("fixture publish failure");
          published = true;
          return { version: 1 };
        },
        agentJSON: async (method, path, body) => {
          assert.equal(published, true);
          if (method === "GET") {
            assert.equal(path, "/api/agent-specs/spec");
            return { version: 3 };
          }
          writes.push(path);
          assert.deepEqual(body, { slot_key: "review", expected_version: 3, kind: "approval_strategy",
            entity_id: "id", entity_name: "Review", source: "cursor_plugin" });
          return { bound: true };
        },
      }, clientId);
      t.after(() => session.close());
      const args = { name: "Review", approver_email: "fixture@example.invalid", publish: true,
        spec_id: "spec", slot_key: "review", spec_version: 2 };
      const response = await session.client.callTool(clientId === "cursor"
        ? { name: "yaaif_approval_strategy_create", arguments: args }
        : { name: "yaaif_access", arguments: { action: "strategy_create", arguments: args } });
      assert.equal(response.isError, true);
      const receipt = response.structuredContent as {
        completed_steps: string[]; failed_step: string; approval_strategy_id: string; next_calls: ToolCall[];
        retry_publish: ToolCall; after_publish: BindingRecovery;
      };
      assert.deepEqual(receipt.completed_steps, ["create"]);
      assert.equal(receipt.failed_step, "publish");
      assert.equal(receipt.approval_strategy_id, "id");
      assert.notEqual((await session.client.callTool(receipt.next_calls[0])).isError, true);
      assert.notEqual((await session.client.callTool(receipt.retry_publish)).isError, true);
      const binding = receipt.after_publish;
      const refresh = await session.client.callTool(binding.next_calls[0]);
      assert.notEqual(refresh.isError, true);
      const retry = binding.retry_binding;
      const inputs = clientId === "cursor" ? retry.arguments : retry.arguments.arguments as Record<string, unknown>;
      assert.equal(inputs.spec_version, undefined);
      inputs.spec_version = (refresh.structuredContent as { spec: { version: number } }).spec.version;
      assert.notEqual((await session.client.callTool(retry)).isError, true);
      assert.deepEqual(writes, ["/api/approval/strategies", "/api/approval/strategies/id/versions/1/publish-reviewed-draft",
        "/api/approval/strategies/id/versions/1/publish-reviewed-draft", "/api/agent-specs/spec/bindings"]);
    });
  }
});

test("access and desktop binding receipts retry only the failed Scenario write", async (t) => {
  for (const specialist of ["access", "desktop"]) {
    await t.test(specialist, async (t) => {
      const writes: string[] = [];
      const mapping = { skill_id: "skill", worker_ids: ["worker"] };
      const isAccess = specialist === "access";
      const session = await openServer(undefined, {
        approvalJSON: async (_method, path) => {
          writes.push(path);
          return { strategy: { id: "strategy" }, versions: [{version: 1, draft_revision: "a".repeat(64)}] };
        },
        controlPlaneJSON: async (method, path, body) => {
          assert.equal(method, "PUT");
          assert.deepEqual(body, { worker_ids: ["worker"], expected_revision: 0 });
          writes.push(path);
          return mapping;
        },
        agentJSON: async (method, path, body) => {
          if (method === "GET") return { version: 4 };
          writes.push(path);
          const input = body as { expected_version: number; entity_id: string; kind: string };
          assert.equal(input.entity_id, isAccess ? "strategy" : "skill");
          assert.equal(input.kind, isAccess ? "approval_strategy" : "desktop_mapping");
          if (input.expected_version !== 4) throw new Error("version conflict");
          return { bound: true };
        },
      });
      t.after(() => session.close());
      const args = { spec_id: "spec", slot_key: "external", spec_version: 3,
        ...(isAccess ? { name: "Review", publish: true, approver_email: "fixture@example.invalid" } : {...mapping, expected_revision: 0}) };
      const response = await session.client.callTool({ name: `yaaif_${specialist}`, arguments: {
        action: isAccess ? "strategy_create" : "skill_mapping_set", arguments: args,
      } });
      assert.equal(response.isError, true);
      const receipt = response.structuredContent as BindingRecovery & {
        completed_steps: string[]; failed_step: string; approval_strategy_id?: string; skill_id?: string; mapping?: unknown;
      };
      assert.deepEqual(receipt.completed_steps, isAccess ? ["create", "publish"] : ["skill_mapping_set"]);
      assert.equal(receipt.failed_step, "scenario_binding");
      assert.equal(receipt.attempted_spec_version, 3);
      assert.equal(isAccess ? receipt.approval_strategy_id : receipt.skill_id, isAccess ? "strategy" : "skill");
      if (!isAccess) assert.deepEqual(receipt.mapping, mapping);
      const refresh = await session.client.callTool(receipt.next_calls[0]);
      const retry = receipt.retry_binding;
      assert.equal(retry.name, `yaaif_${specialist}`);
      const inputs = retry.arguments.arguments as Record<string, unknown>;
      assert.equal(inputs.spec_version, undefined);
      inputs.spec_version = (refresh.structuredContent as { spec: { version: number } }).spec.version;
      assert.notEqual((await session.client.callTool(retry)).isError, true);
      assert.deepEqual(writes, [
        ...(isAccess ? ["/api/approval/strategies", "/api/approval/strategies/strategy/versions/1/publish-reviewed-draft"]
          : ["/api/desktop/skill-mappings-reviewed/skill"]),
        "/api/agent-specs/spec/bindings", "/api/agent-specs/spec/bindings",
      ]);
    });
  }
});

test("operations decide honors claim_first before sending the decision", async (t) => {
  const steps: string[] = [];
  let claimError = "";
  const session = await openServer({}, {
    approvalJSON: async (method, path, body) => {
      assert.equal(method, "POST");
      const step = path.split("/").at(-1)!;
      steps.push(step);
      if (step === "claim" && claimError) throw new Error(claimError);
      if (step === "decide") assert.deepEqual(body, {
        decision: "approve", comment: undefined, channel: "admin", idempotency_key: "d1",
      });
      return { ok: true };
    },
  });
  t.after(session.close);
  const decide = (claim_first?: boolean) => session.client.callTool({
    name: "yaaif_operations", arguments: { action: "decide", arguments: {
      task_id: "a1", decision: "approve", idempotency_key: "d1", claim_first,
    } },
  });
  for (claimError of ["409 conflict", "503 service unavailable"]) {
    const result = await decide(true);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.task_id, "a1");
    assert.equal(result.structuredContent?.failed_step, "claim");
    assert.match(String(result.structuredContent?.detail), new RegExp(claimError));
    assert.deepEqual(steps.splice(0), ["claim"]);
  }
  claimError = "";
  assert.notEqual((await decide(true)).isError, true);
  assert.deepEqual(steps.splice(0), ["claim", "decide"]);
  for (const option of [false, undefined]) {
    assert.notEqual((await decide(option)).isError, true);
    assert.deepEqual(steps.splice(0), ["decide"]);
  }
});

test("lost approval responses are reconciled through the inbox without replaying a write", async t => {
  let claimCount = 0;
  let decisionCount = 0;
  let status = "open";
  const backend = createServer(async (req, res) => {
    if (req.method === "POST") {
      for await (const _chunk of req) { /* Record the completed request. */ }
      if (req.url?.endsWith("/claim")) { claimCount++; status = "claimed"; }
      else { decisionCount++; status = "approved"; }
      req.socket.destroy();
    } else res.end(JSON.stringify({items: [{id: "task", status}]}));
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  t.after(() => { backend.closeAllConnections(); return new Promise<void>(resolve => backend.close(() => resolve())); });
  const api = new ApiClient({ approvalBaseUrl: `http://127.0.0.1:${(backend.address() as AddressInfo).port}` } as Config,
    {accessToken: async () => ({token: "fixture", session: {tenant_id: "tenant", subject: "user"}})} as AuthClient);
  const session = await openServer({}, {approvalJSON: api.approvalJSON.bind(api)});
  t.after(session.close);
  for (const [action, args, observed] of [
    ["claim", {task_id: "task"}, "claimed"],
    ["decide", {task_id: "task", decision: "approve", claim_first: true}, "claimed"],
    ["decide", {task_id: "task", decision: "approve"}, "approved"],
  ] as const) {
    await api.approvalJSON("GET", "/warm");
    const result = await session.client.callTool({name: "yaaif_operations", arguments: {action, arguments: args}});
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent?.outcome, "unknown");
    const [check] = result.structuredContent!.next_calls as ToolCall[];
    assert.equal(check.arguments.action, "task_status");
    const checked = await session.client.callTool(check);
    assert.deepEqual(checked.structuredContent?.task, {id: "task", status: observed});
  }
  assert.deepEqual([claimCount, decisionCount], [2, 1]);
});

test("reviewed credential profiles reject a second editor's stale bindings", async t => {
  let revision = 2;
  let bindings: unknown;
  const server_id = "server";
  const session = await openServer({}, {agentJSON: async (method, path, body, opts) => {
    if (method === "GET" && path.endsWith("/credential-profiles")) return {items: [{profile_name: "default", revision}]};
    assert.equal(method, "PUT");
    if (Number(opts?.headers?.["If-Match"]) !== revision) {
      throw new ApiHttpError("revision changed", 409, {code: "profile_revision_conflict"});
    }
    assert.equal(opts?.retryStaleSocket, false);
    bindings = (body as {credential_bindings: unknown}).credential_bindings;
    return {revision: ++revision};
  }});
  t.after(session.close);
  const save = (name: string, expected_revision?: number) => session.client.callTool({name: "yaaif_credentials",
    arguments: {action: "profile_upsert", arguments: {server_id, profile_name: "default", expected_revision,
      credential_bindings: [{binding_name: name, field_map: {}}]}}});
  assert.notEqual((await save("first", 2)).isError, true);
  for (const expected of [2, undefined]) {
    const result = await save("second", expected);
    assert.equal(result.structuredContent?.code, "profile_revision_conflict");
    const [refresh] = result.structuredContent!.next_calls as ToolCall[];
    const current = await session.client.callTool(refresh);
    assert.deepEqual(current.structuredContent?.result, {items: [{profile_name: "default", revision: 3}]});
  }
  assert.deepEqual(bindings, [{binding_name: "first", field_map: {}}]);
});

test("destination header rebinding requires a destination credential on every mapping", async t => {
  const id = "11111111-1111-4111-8111-111111111111";
  const writes: unknown[] = [];
  const session = await openServer({}, {agentJSON: async (method, path, body, opts) => {
    if (method === "GET") {
      assert.equal(opts?.expectedContext?.tenant, "tenant");
      if (path.endsWith("/credential-profiles")) return {items: [{profile_name: "reviewed", revision: 5, is_default: true}]};
      assert.equal(path, "/api/mcp-tools/servers/" + id);
      return {id, header_mappings: (writes[0] as {header_mappings: unknown[]})?.header_mappings};
    }
    assert.equal(method, "PUT");
    assert.equal(path, "/api/mcp-tools/servers/" + id + "/credential-profiles/reviewed/header-mappings");
    assert.equal(opts?.headers?.["If-Match"], "4");
    assert.equal(opts?.retryStaleSocket, false);
    if (writes.length) throw new ApiHttpError("stale profile", 409, {code: "profile_revision_conflict"});
    writes.push(body);
    return {mcp_server_id: id, profile_name: "reviewed", revision: 5, credential_audience: "personal_ok"};
  }});
  t.after(session.close);
  const bind = (mapping: Record<string, string>) => session.client.callTool({name: "yaaif_mcp", arguments: {
    action: "server_set_header_mappings", arguments: {server_id: id, profile_name: "reviewed", expected_revision: 4, header_mappings: [mapping]}}});
  const header = {header_name: "Authorization", credential_key: "token", value_prefix: "Bearer "};
  assert.equal((await bind(header)).isError, true);
  const selected = {...header, credential_id: "dest-credential"};
  assert.notEqual((await bind(selected)).isError, true);
  const stale = await bind(selected);
  assert.equal(stale.structuredContent?.code, "profile_revision_conflict");
  const [refresh] = stale.structuredContent!.next_calls as ToolCall[];
  assert.equal(refresh.name, "yaaif_mcp");
  const reviewed = await session.client.callTool(refresh);
  assert.deepEqual(reviewed.structuredContent?.credential_profiles, [{profile_name: "reviewed", revision: 5, is_default: true}]);
  assert.deepEqual(writes, [{header_mappings: [selected]}]);
});

test("deployment status keeps pod fields and bounds recent Kubernetes events", async (t) => {
  const pods = { namespace: "ns", deployment: { ready_replicas: 0 }, pods: [{ name: "p" }] };
  const session = await openServer({}, {
    apiJSON: async (_method, path) => {
      if (path.endsWith("/pods")) return pods;
      assert.equal(path, "/api/mcp-deployments/mcp%2F1/events?limit=2");
      return { items: [
        { reason: "BackOff", message: "x".repeat(3000) }, { reason: "Failed" }, { reason: "Scheduled" },
      ] };
    },
  });
  t.after(session.close);
  const result = await session.client.callTool({ name: "yaaif_deployments", arguments: {
    action: "k8s_status", arguments: { deployment_id: "mcp/1", event_limit: 2 },
  } });
  assert.notEqual(result.isError, true);
  assert.deepEqual(result.structuredContent, { ...pods, events: [
    { reason: "BackOff", message: "x".repeat(1024) + "…", message_truncated: true }, { reason: "Failed" },
  ] });
});

test("deployment status preserves modern and legacy pod data when events are unavailable", async (t) => {
  const paths: string[] = [];
  let podStatus = 200;
  const session = await openServer({}, {
    apiJSON: async (_method, path) => {
      paths.push(path);
      if (path.endsWith("/pods")) {
        if (podStatus !== 200) throw new ApiHttpError("pod status unavailable", podStatus);
        return { pods: [{ name: "p" }] };
      }
      if (path.endsWith("/k8s/pod")) return { name: "p" };
      if (path.endsWith("/k8s/deployment")) return { name: "d" };
      assert.ok(path.endsWith("/events?limit=20"));
      throw new ApiHttpError("events unavailable", podStatus === 200 ? 403 : 404);
    },
  });
  t.after(session.close);
  const status = () => session.client.callTool({ name: "yaaif_deployments", arguments: {
    action: "k8s_status", arguments: { deployment_id: "d" },
  } });
  const modern = await status();
  assert.notEqual(modern.isError, true);
  assert.deepEqual(modern.structuredContent?.pods, [{ name: "p" }]);
  assert.equal((modern.structuredContent?.errors as { events: { http_status: number } }).events.http_status, 403);
  assert.equal(modern.structuredContent?.events, undefined);

  podStatus = 404;
  const legacy = await status();
  assert.notEqual(legacy.isError, true);
  assert.deepEqual(legacy.structuredContent?.pod, { name: "p" });
  assert.deepEqual(legacy.structuredContent?.deployment, { name: "d" });
  assert.equal((legacy.structuredContent?.errors as { events: { http_status: number } }).events.http_status, 404);

  paths.length = 0;
  podStatus = 403;
  assert.equal((await status()).isError, true);
  assert.deepEqual(paths, ["/api/mcp-deployments/d/pods"]);
});

test("plan dry-run resolves the exposed client registry and validates nested calls without dispatch", async (t) => {
  for (const client of ["opencode", "cursor"] as const) {
    const session = await openServer({}, {}, client);
    t.after(session.close);
    const dryRun = (actions: Array<{ tool: string; arguments?: unknown }>) => session.client.callTool(client === "opencode"
      ? { name: "yaaif_plans", arguments: { action: "dry_run", arguments: { actions } } }
      : { name: "yaaif_plan_dry_run", arguments: { actions } });
    const step = (action: string, args: Record<string, unknown>) => client === "opencode"
      ? { tool: "YAA_F_yaaif_deployments", arguments: { action, arguments: args } }
      : { tool: "yaaif_mcp_deployment_" + action, arguments: args };
    const valid = await dryRun([step("status", { deployment_id: "d" }), step("redeploy", { deployment_id: "d" })]);
    assert.notEqual(valid.isError, true, JSON.stringify(valid.content));
    assert.equal(valid.structuredContent?.mutating_action_count, 1);
    const invalid = await dryRun([step("missing", {}), step("status", {}), step("status", { deployment_id: "d", typo: true }),
      { tool: client === "opencode" ? "yaaif_mcp_deployment_status" : "yaaif_deployments" }]);
    assert.equal(invalid.isError, true);
    assert.deepEqual((invalid.structuredContent?.checks as Array<{ valid: boolean }>).map(c => c.valid), [false, false, false, false]);
    assert.deepEqual(session.calls, []);
  }
});

test("artifact deletion only omits the version for an explicit confirmed all-version request", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const session = await openServer({}, {}, client);
    t.after(session.close);
    const del = (args: Record<string, unknown>) => {
      const input = { artifact_name: "report.txt", session_id: "s", confirm: true, ...args };
      return session.client.callTool(client === "opencode"
        ? { name: "yaaif_files", arguments: { action: "artifact_delete", arguments: input } }
        : { name: "yaaif_file_artifact_delete", arguments: input });
    };
    for (const version of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await del({ version })).isError, true);
    }
    assert.equal((await del({ confirm: false })).isError, true);
    assert.deepEqual(session.calls, []);
    assert.notEqual((await del({ version: 2 })).isError, true);
    assert.notEqual((await del({})).isError, true);
    const path = "/api/files/artifacts?artifact_name=report.txt&session_id=s";
    assert.deepEqual(session.calls, [{ method: "DELETE", path: path + "&version=2" }, { method: "DELETE", path }]);
  }
});

test("binding uses a single atomic request for the exact selected environment name", async t => {
  const session = await openServer({}, { apiJSON: async (method, path, body) => {
    assert.equal(method, "PUT");
    assert.equal(path, "/api/mcp-deployments/d/secret-env-binding");
    assert.deepEqual(body, { env_name: "reports_KEY", credential_id: "c", credential_key: "api_key" });
    return { id: "d", name: "demo" };
  } });
  t.after(session.close);
  const result = await session.client.callTool({ name: "yaaif_api_keys", arguments: {
    action: "bind_deployment", arguments: { deployment_id: "d", env_name: "reports_KEY", credential_id: "c" },
  } });
  assert.notEqual(result.isError, true);
});

test("desktop publish receipts resume only the upload or final read", async t => {
  const uuid = "11111111-1111-1111-1111-111111111111";
  const dir = await mkdtemp(join(tmpdir(), "yaaif-resume-publish-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = join(dir, "stdio-server.js");
  await writeFile(entry, "original");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo-mcp-service", version: "2" }));
  for (const client of ["opencode", "cursor"] as const) {
    for (const failure of ["upload", "refresh"]) {
      const writes: string[] = [];
      const artifacts: Array<Record<string, string>> = [];
      let version = "2";
      let revision = 1;
      let failRead = false;
      let uploadFailure = failure === "upload";
      const session = await openServer({}, {
        apiJSON: async (method, path) => {
          if (method === "GET" && path.includes("?")) return { items: [] };
          if (method === "GET" && failRead) { failRead = false; throw new Error("refresh unavailable"); }
          if (method !== "GET") writes.push(method);
          return { id: uuid, revision, tool_key: "demo.mcp", version, artifacts };
        },
        apiForm: async (_method, path, fields, file) => {
          writes.push("upload");
          assert.equal(_method, "PUT");
          assert.equal(path, "/api/desktop/tool-packages/" + uuid + "/revisions/1/artifacts/linux");
          assert.equal(fields.previous_sha256, "absent");
          assert.equal(fields.expected_package_version, "2");
          if (uploadFailure) { uploadFailure = false; throw new Error("interrupted upload"); }
          const artifact = { ...fields, sha256: createHash("sha256").update(file.body).digest("hex") };
          artifacts.push(artifact);
          revision++;
          failRead = failure === "refresh";
          return artifact;
        },
      }, client);
      t.after(session.close);
      const args = { source_dir: dir, platform: "linux", ...(failure === "refresh" ? { mode: "update", package_id: uuid } : { mode: "add" }) };
      const publish = await session.client.callTool(client === "opencode"
        ? { name: "yaaif_desktop", arguments: { action: "tool_package_publish", arguments: args } }
        : { name: "yaaif_desktop_tool_package_publish", arguments: args });
      assert.equal(publish.isError, true);
      const receipt = publish.structuredContent!;
      assert.equal(receipt.package_id, uuid);
      assert.equal(receipt.failed_step, failure);
      assert.deepEqual(receipt.completed_steps, failure === "upload" ? ["create"] : ["update", "upload"]);
      const [refresh] = receipt.next_calls as ToolCall[];
      assert.notEqual((await session.client.callTool(refresh)).isError, true);
      if (failure === "upload") {
        const retry = receipt.resume_upload as ToolCall;
        assert.match(String(receipt.expected_sha256), /^[a-f0-9]{64}$/);
        assert.equal(receipt.platform, "linux");
        assert.deepEqual(writes, ["POST", "upload"]);
        artifacts.push({ platform: "linux", entrypoint: "another", sha256: "f".repeat(64) });
        const conflict = await session.client.callTool(retry);
        assert.equal(conflict.isError, true);
        assert.equal(conflict.structuredContent?.code, "artifact_conflict");
        assert.deepEqual(writes, ["POST", "upload"]);
        artifacts.length = 0;
        version = "3";
        assert.equal((await session.client.callTool(retry)).isError, true);
        version = "2";
        await writeFile(entry, "different");
        assert.equal((await session.client.callTool(retry)).isError, true);
        await writeFile(entry, "original");
        assert.deepEqual(writes, ["POST", "upload"]);
        assert.notEqual((await session.client.callTool(retry)).isError, true);
        assert.equal((await session.client.callTool(retry)).structuredContent?.already_uploaded, true);
        const staleArgs = client === "opencode" ? retry.arguments.arguments as Record<string, unknown> : retry.arguments;
        const staleReceipt = { ...staleArgs, previous_sha256: staleArgs.expected_sha256 };
        const ambiguous = await session.client.callTool(specialistCall(client, "yaaif_desktop", "tool_package_upload_artifact",
          "yaaif_desktop_tool_package_upload_artifact", staleReceipt));
        assert.equal(ambiguous.structuredContent?.code, "artifact_conflict");
        assert.deepEqual(writes, ["POST", "upload", "upload"]);
      } else {
        assert.deepEqual(writes, ["PUT", "upload"]);
      }
    }
  }
});

test("access edits metadata and publishes the reviewed draft version returned by the service", async t => {
  const id = "strategy";
  for (const client of ["opencode", "cursor"] as const) {
    const calls: Array<[string, string, unknown]> = [];
    const definition = { object_type: "WORKFLOW_PAUSE", stages: [] };
    const session = await openServer({}, { approvalJSON: async (method, path, body) => {
      calls.push([method, path, body]);
      if (path.endsWith("/versions")) return { version: 8, status: "draft", definition, published_version_at_creation: 6, draft_revision: "a".repeat(64) };
      return { strategy: { id } };
    } }, client);
    t.after(session.close);
    const call = (action: string, args: Record<string, unknown>) => session.client.callTool(client === "opencode"
      ? { name: "yaaif_access", arguments: { action, arguments: { strategy_id: id, ...args } } }
      : { name: "yaaif_approval_" + action, arguments: { strategy_id: id, ...args } });
    assert.equal((await call("strategy_update", {})).isError, true);
    assert.equal((await call("strategy_publish", { version: 0 })).isError, true);
    assert.equal((await call("strategy_version_create", { base_version: -1 })).isError, true);
    assert.deepEqual(calls, []);
    const path = "/api/approval/strategies/strategy";
    assert.notEqual((await call("strategy_update", { description: "", priority: 0 })).isError, true);
    const result = await call("strategy_version_create", { definition });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.version, 8);
    assert.deepEqual(calls, [["PUT", path, { description: "", priority: 0 }], ["POST", path + "/versions", { definition }]]);
    assert.notEqual((await session.client.callTool(result.structuredContent?.publish_call as ToolCall)).isError, true);
    assert.deepEqual(calls[2], ["POST", path + "/versions/8/publish-reviewed-draft", {expected_published_version: 6, expected_draft_revision: "a".repeat(64)}]);
  }
});

function specialistCall(client: "opencode" | "cursor", router: string, action: string, direct: string, args: Record<string, unknown>) {
  return client === "opencode"
    ? { name: router, arguments: { action, arguments: args } }
    : { name: direct, arguments: args };
}

test("a lost strategy draft or document response yields one write and a callable read-only receipt", async t => {
  const content = "Résumé\r\n";
  const kind = "technical_spec";
  const writes: string[] = [];
  let document = "";
  const versions: number[] = [];
  const backend = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    if (req.method === "POST" || req.method === "PUT") {
      writes.push(req.method);
      if (req.method === "POST") versions.push(versions.length + 1);
      else document = JSON.parse(Buffer.concat(chunks).toString()).content;
      req.socket.destroy();
      return;
    }
    if (req.url?.endsWith("/download")) return res.end(document);
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/files")) return res.end(JSON.stringify({files: [{kind, file_id: "saved"}]}));
    res.end(JSON.stringify({versions}));
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  t.after(() => { backend.closeAllConnections(); return new Promise<void>(resolve => backend.close(() => resolve())); });
  const base = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
  const endpoints = {approvalBaseUrl: base, apiBaseUrl: base, agentBaseUrl: base};
  const api = new ApiClient(endpoints as Config, {accessToken: async () =>
    ({ token: "fixture", session: {tenant_id: "tenant", subject: "user"} })} as AuthClient);
  for (const client of ["opencode", "cursor"] as const) {
    const session = await openServer({}, {approvalJSON: api.approvalJSON.bind(api), agentJSON: api.agentJSON.bind(api),
      agentBytes: api.agentBytes.bind(api)}, client, endpoints);
    t.after(session.close);
    await api.approvalJSON("GET", "/warm");
    const draft = await session.client.callTool(specialistCall(client, "yaaif_access", "strategy_version_create",
      "yaaif_approval_strategy_version_create", {strategy_id: "sample", base_version: 1}));
    assert.equal(draft.structuredContent?.outcome, "unknown");
    const [lookup] = draft.structuredContent!.next_calls as ToolCall[];
    const observed = await session.client.callTool(lookup);
    assert.deepEqual(observed.structuredContent?.strategy, {versions});
    const upload = await session.client.callTool(specialistCall(client, "yaaif_scenario_admin", "file_put",
      "yaaif_agent_spec_file_put", {spec_id: "spec", kind, content, expected_file_id: "before"}));
    assert.equal(upload.structuredContent?.outcome, "unknown");
    const digest = createHash("sha256").update(content).digest("hex");
    assert.equal(upload.structuredContent!.draft_sha256, digest);
    const [read] = upload.structuredContent!.next_calls as ToolCall[];
    const verified = await session.client.callTool(read);
    assert.notEqual(verified.isError, true);
    assert.equal(verified.structuredContent?.sha256, digest);
    assert.deepEqual(writes.splice(0), ["POST", "PUT"]);
  }
});

test("plan dry-runs validate single and catalog Scenario apply revisions including resume receipts", async t => {
  const profiles = {source_profile_id: "from", destination_profile_id: "to"};
  const digest = "a".repeat(64);
  const review = {source: digest, destination: digest, draft: digest};
  const resume_from = {...profiles, source_tenant_id: "a", destination_tenant_id: "b", applied: [], scenario_reviews: {spec: review}, scenario_revisions: {spec: 2}};
  for (const client of ["opencode", "cursor"] as const) {
    const session = await openServer({}, {}, client);
    t.after(session.close);
    const validate = async (action: string, args: Record<string, unknown>) => {
      const call = specialistCall(client, "yaaif_migration", action, "yaaif_" + action, {...profiles, dry_run: false, confirm: true, ...args});
      const plan = await session.client.callTool(specialistCall(client, "yaaif_plans", "dry_run", "yaaif_plan_dry_run", {actions: [{tool: call.name, arguments: call.arguments}]}));
      return !plan.isError;
    };
    assert.equal(await validate("scenario_copy", {spec_id: "spec"}), false);
    assert.equal(await validate("scenario_copy", {spec_id: "spec", revision: 2}), false);
    assert.equal(await validate("scenario_copy", {spec_id: "spec", revision: 2, expected_review: review}), true);
    assert.equal(await validate("scenario_copy", {spec_id: "spec", dry_run: true}), true);
    assert.equal(await validate("catalog_copy", {scenarios: ["spec"]}), false);
    assert.equal(await validate("catalog_copy", {scenarios: ["spec"], scenario_revisions: {spec: 2}}), false);
    assert.equal(await validate("catalog_copy", {scenarios: ["spec"], scenario_reviews: {spec: review}, scenario_revisions: {spec: 2}}), true);
    assert.equal(await validate("catalog_copy", {scenarios: ["spec"], resume_from}), true);
    assert.equal(await validate("catalog_copy", {scenarios: ["spec", "other"], resume_from}), false);
    assert.equal(await validate("catalog_copy", {scenarios: ["spec"], resume_from, scenario_revisions: {spec: 3}}), false);
  }
});

test("incomplete Scenario bindings are rejected before writes and create supports deferred binding", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const requests: string[] = [];
    const api: FixtureRequest = async (method, path) => {
      requests.push(method + " " + path);
      return { id: "dep", external_mcp_server_id: "server" };
    };
    const session = await openServer({}, { approvalJSON: api, agentJSON: api, apiJSON: api, controlPlaneJSON: api }, client);
    t.after(session.close);
    const create = (args: Record<string, unknown>) => session.client.callTool(specialistCall(client, "yaaif_deployments", "create",
      "yaaif_mcp_deployment_create", { name: "demo", image: "example", ...args }));
    for (const slot of [{ spec_id: "spec" }, { slot_key: "slot" }, { spec_version: 2 }, { spec_id: "spec", spec_version: 2 },
      { slot_key: "slot", spec_version: 2 }, { spec_id: "spec", slot_key: "slot" }, { spec_id: " ", slot_key: "slot", spec_version: 2 }]) {
      const calls = [
        specialistCall(client, "yaaif_desktop", "skill_mapping_set", "yaaif_desktop_skill_mapping_set", { skill_id: "s", worker_ids: ["w"], expected_revision: 0, ...slot }),
        specialistCall(client, "yaaif_access", "strategy_create", "yaaif_approval_strategy_create", { name: "test", approver_email: "a@example.org", ...slot }),
        specialistCall(client, "yaaif_deployments", "register", "yaaif_mcp_deployment_register", { deployment_id: "dep", ...slot }),
      ];
      for (const call of calls) assert.equal((await session.client.callTool(call)).isError, true);
      if (!(slot.spec_id === "spec" && slot.slot_key === "slot")) assert.equal((await create(slot)).isError, true);
    }
    assert.deepEqual(requests, []);
    const deferred = await create({ spec_id: "spec", slot_key: "slot" });
    assert.equal((deferred.structuredContent?.scenario_binding as { pending: boolean }).pending, true);
    assert.deepEqual(requests, ["POST /api/mcp-deployments"]);
  }
});

test("deployment create and update use Kubernetes fields and preserve unrelated edits", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const requests: Array<{ method: string; body: unknown }> = [];
    const session = await openServer({}, { apiJSON: async (method, _path, body) => {
      requests.push({ method, body });
      return { id: "d", resource: { kind: "MCPServer" } };
    } }, client);
    t.after(session.close);
    const call = (action: string, args: Record<string, unknown>) => session.client.callTool(specialistCall(client, "yaaif_deployments", action,
      "yaaif_mcp_deployment_" + action, args));
    const fields = { name: "test", image: "image", exposure: { type: "NodePort", node_port: 30022, host: "workers.example" },
      health_path: "/ready", image_pull_policy: "IfNotPresent", volume_mounts: [{ claim_name: "data", mount_path: "/data" }], run_as_root: false };
    const created = await call("create", fields);
    assert.notEqual(created.isError, true);
    assert.ok(!Object.hasOwn(created.structuredContent!, "deployment_method"));
    const update = { exposure: { host: "" }, registry_credential_id: "c", auto_register: false, env: {} };
    assert.notEqual((await call("update", { deployment_id: "d", ...update })).isError, true);
    assert.notEqual((await call("update", { deployment_id: "d", clear_registry_credential_id: true,
      clear_source_git_remote_url: true, clear_source_git_credential_id: true })).isError, true);
    assert.equal((await call("update", { deployment_id: "d" })).isError, true);
    assert.match(String(created.structuredContent?.operation_id), /^[0-9a-f-]{36}$/);
    assert.deepEqual(requests, [{ method: "POST", body: {...fields, operation_id: created.structuredContent?.operation_id} }, { method: "PUT", body: update },
      { method: "PUT", body: { registry_credential_id: "", source_git_remote_url: "", source_git_credential_id: "" } }]);
    if (client === "opencode") {
      const help = await session.client.callTool({name: "yaaif_deployments", arguments: {action: "help", operation: "update"}});
      const properties = (help.structuredContent!.operation as {input_schema: {properties: Record<string, unknown>}}).input_schema.properties;
      assert.ok(properties.exposure && properties.health_path && properties.image_pull_policy);
      for (const obsolete of ["deployment_method", "endpoint_mode", "endpoint_host", "clear_endpoint_host"]) assert.ok(!(obsolete in properties));
    }
  }
});

test("binding recovery checks status and retries only redeploy through the selected client", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const requests: string[] = [];
    let rolloutAttempts = 0;
    const session = await openServer({}, { apiJSON: async (method, path, body) => {
      requests.push(method + " " + path);
      if (method === "PUT") assert.deepEqual(body, { env_name: "MY_KEY", credential_id: "cred", credential_key: "api_key" });
      if (method === "POST" && ++rolloutAttempts === 1) throw new ApiHttpError("redeploy requires a running deployment", 409);
      return { id: "d", name: "demo", image: "concurrent-image", phase: "pending" };
    } }, client);
    t.after(session.close);
    const result = await session.client.callTool(specialistCall(client, "yaaif_api_keys", "bind_deployment", "yaaif_api_key_bind_deployment",
      { deployment_id: "d", credential_id: "cred", env_name: "MY_KEY", redeploy: true }));
    assert.equal(result.isError, true);
    const receipt = result.structuredContent!;
    assert.deepEqual(receipt.completed_steps, ["bind"]);
    assert.equal(receipt.failed_step, "redeploy");
    assert.equal(receipt.partial_success, true);
    const status = await session.client.callTool((receipt.next_calls as ToolCall[])[0]);
    assert.equal(status.structuredContent?.rollout_ready, false);
    assert.notEqual((await session.client.callTool(receipt.retry_redeploy as ToolCall)).isError, true);
    assert.deepEqual(requests, ["PUT /api/mcp-deployments/d/secret-env-binding",
      "POST /api/mcp-deployments/d/redeploy", "GET /api/mcp-deployments/d", "POST /api/mcp-deployments/d/redeploy"]);
  }
});

test("a replacement receipt carries the original digest into the conditional upload", async t => {
  const uuid = "11111111-1111-4111-8111-111111111111";
  const dir = await mkdtemp(join(tmpdir(), "archive-conflict-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "stdio-server.js"), "updated");
  await writeFile(join(dir, "package.json"), JSON.stringify({ name: "demo-mcp-service", version: "2" }));
  const original = "a".repeat(64);
  const writes: string[] = [];
  let revision = 2;
  const session = await openServer({}, {
    apiJSON: async (method) => {
      if (method !== "GET") writes.push(method);
      return { id: uuid, tool_key: "demo.mcp", version: "2", revision, artifacts: [{ platform: "linux", sha256: original }] };
    },
    apiForm: async (method, path, fields) => {
      writes.push(method + " " + path);
      assert.equal(fields.previous_sha256, original);
      assert.equal(fields.expected_package_version, "2");
      if (writes.length === 2) throw new Error("Interrupted");
      throw new ApiHttpError("Archive changed before commit", 409);
    },
  });
  t.after(session.close);
  const publish = await session.client.callTool({ name: "yaaif_desktop", arguments: { action: "tool_package_publish",
    arguments: { mode: "update", package_id: uuid, source_dir: dir, platform: "linux" } } });
  const retry = publish.structuredContent!.resume_upload as ToolCall;
  const { previous_sha256, ...legacyArgs } = retry.arguments.arguments as Record<string, unknown>;
  assert.equal(previous_sha256, original);
  assert.equal(legacyArgs.expected_revision, 2);
  const beforeRetry = [...writes];
  revision = 3;
  const stale = await session.client.callTool(retry);
  assert.equal(stale.structuredContent?.code,"artifact_conflict");
  assert.deepEqual(writes,beforeRetry);
  revision = 2;
  const legacy = await session.client.callTool({ ...retry, arguments: { ...retry.arguments, arguments: legacyArgs } });
  assert.equal(legacy.isError, true);
  const response = await session.client.callTool(retry);
  assert.equal(response.isError, true);
  assert.equal(response.structuredContent?.code, "artifact_conflict");
  assert.notEqual((await session.client.callTool((response.structuredContent?.next_calls as ToolCall[])[0])).isError, true);
  const path = "/api/desktop/tool-packages/" + uuid + "/revisions/2/artifacts/linux";
  assert.deepEqual(writes, ["PUT", "PUT " + path, "PUT " + path]);
});

test("dry-run and execution agree on binding tuples and empty deployment patches", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const requests: string[] = [];
    const api: FixtureRequest = async (method, path) => { requests.push(method + " " + path); return {}; };
    const session = await openServer({}, { approvalJSON: api, agentJSON: api, apiJSON: api, controlPlaneJSON: api }, client);
    t.after(session.close);
    const make = (router: string, prefix: string, action: string, args: Record<string, unknown>) =>
      specialistCall(client, router, action, prefix + action, args);
    const dry = (call: ToolCall) => session.client.callTool(make("yaaif_plans", "yaaif_plan_", "dry_run",
      { actions: [{ tool: call.name, arguments: call.arguments }] }));
    const deploy = (action: string, args: Record<string, unknown>) => make("yaaif_deployments", "yaaif_mcp_deployment_", action, args);
    for (const [call, reason] of [
      [deploy("create", { name: "test", image: "demo", slot_key: "x" }), "Supply both"],
      [deploy("register", { deployment_id: "d", slot_key: "x" }), "Scenario binding requires"],
      [deploy("update", { deployment_id: "d", clear_registry_credential_id: true, registry_credential_id: "replacement" }), "Choose either"],
      [deploy("update", { deployment_id: "d", clear_source_git_remote_url: true, source_git_remote_url: "remote" }), "Choose either"],
      [deploy("update", { deployment_id: "d", clear_source_git_credential_id: true, source_git_credential_id: "replacement" }), "Choose either"],
      [deploy("update", { deployment_id: "d", clear_registry_credential_id: false }), "at least one deployment field"],
      [make("yaaif_desktop", "yaaif_desktop_", "skill_mapping_set", { skill_id: "s", worker_ids: ["w"], expected_revision: 0, spec_version: 2 }), "Scenario binding requires"],
      [specialistCall(client, "yaaif_access", "strategy_create", "yaaif_approval_strategy_create",
        { name: "s", definition: {}, spec_id: "s" }), "Scenario binding requires"],
      [specialistCall(client, "yaaif_access", "strategy_create", "yaaif_approval_strategy_create",
        { name: "s", approver_email: " " }), "approver_email is required"],
    ] as const) {
      for (const result of [await dry(call), await session.client.callTool(call)]) {
        assert.equal(result.isError, true);
        assert.match(JSON.stringify(result.content), new RegExp(reason));
      }
    }
    for (const call of [deploy("create", { name: "demo", image: "demo", spec_id: "s", slot_key: "x" }),
      deploy("update", { deployment_id: "d", clear_registry_credential_id: true })]) {
      assert.notEqual((await dry(call)).isError, true);
    }
    assert.deepEqual(requests, []);
  }
});

test("pending approval receipts preserve selection and return an exact read-only follow-up", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const posts: string[] = [];
    let status = "verifying";
    const session = await openServer({}, { approvalJSON: async (method, path, body) => {
      if (method === "POST") {
        assert.equal(path, "/api/approval/tasks/task-1/decide");
        assert.equal((body as {selection: string}).selection, "Option A");
        posts.push(path);
        return status === "verifying" ? { status, code: "approval_input_verifying" } : { status: "accepted", outbox_id: "o" };
      }
      assert.equal(path, "/api/approval/inbox/tasks?ids=task-1&status_scope=all");
      return { items: [{ id: "unrelated", status: "approved" }, { id: "task-1", status }] };
    } }, client);
    t.after(session.close);
    for (status of ["verifying", "open"]) {
      const receipt = await session.client.callTool(specialistCall(client, "yaaif_operations", "decide", "yaaif_approval_task_decide",
        { task_id: "task-1", decision: "approve", selection: "Option A" }));
      assert.equal(receipt.structuredContent?.pending, true);
      const [follow] = receipt.structuredContent!.next_calls as ToolCall[];
      const read = await session.client.callTool(follow);
      assert.deepEqual(read.structuredContent?.task, { id: "task-1", status });
    }
    assert.equal(posts.length, 2);
  }
});

test("wildcards require exact tenant servers and retain partial catalog evidence", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    let unavailable = false;
    const session = await openServer({}, { agentJSON: async (method, path, _body, opts) => {
      assert.equal(opts?.expectedContext?.tenant, "tenant");
      assert.equal(opts?.expectedContext?.subject, "user");
      assert.equal(method, "GET");
      if (path === "/api/local-tools?names_only=true") return { names: ["local"] };
      if (path === "/api/mcp-tools?limit=200&offset=0") return { items: [{ name: "external" }] };
      if (path === "/api/mcp-tools/servers?limit=200&offset=0") {
        return { items: [{ server_name: "First", id: "1" }], pagination: { has_more: true, next_offset: 1 } };
      }
      assert.equal(path, "/api/mcp-tools/servers?limit=200&offset=1");
      if (unavailable) throw new Error("catalog unavailable");
      return { items: [{ server_name: "Report Service", id: "report-id" }], pagination: { has_more: false } };
    } }, client);
    t.after(session.close);
    const check = () => session.client.callTool(specialistCall(client, "yaaif_skills", "tools_check", "yaaif_skill_tools_check",
      { tools: ["first:*", "report-service:*", "report-id:*", "report:*", "wrong:*", "local", "external"] }));
    const complete = (await check()).structuredContent!;
    assert.deepEqual(complete.found_mcp, ["first:*", "report-service:*", "report-id:*", "external"]);
    assert.deepEqual(complete.missing, ["report:*", "wrong:*"]);
    unavailable = true;
    const partial = (await check()).structuredContent!;
    assert.deepEqual(partial.unknown, ["report-service:*", "report-id:*", "report:*", "wrong:*"]);
    assert.deepEqual(partial.missing, []);
    assert.deepEqual(partial.found_mcp, ["first:*", "external"]);
    assert.match(JSON.stringify(partial.catalog_errors), /catalog unavailable/);
  }
});

test("Scenario document verification compares upload ID and downloaded bytes through both clients", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const kind = "technical_spec";
    const content = "Résumé\r\n";
    let stored = content, id = "one", swap = false, downloads = 0;
    const session = await openServer({}, {
      agentJSON: async (method, path, body) => {
        assert.equal(path, method === "PUT" ? "/api/agent-specs/spec/files/technical_spec/current" : "/api/agent-specs/spec/files");
        if (method === "PUT") assert.deepEqual(body, { kind, content, create_only: true });
        const file = { kind, file_id: id, filename: "same.md" };
        return method === "PUT" ? file : { files: [file] };
      },
      agentBytes: async (path, limit, opts) => {
        assert.equal(path, "/api/agent-specs/spec/files/technical_spec/download");
        assert.equal(limit, 2 << 20);
        assert.equal(opts?.expectedContext?.tenant, "tenant");
        downloads++;
        if (swap) id = "other";
        return Buffer.from(stored);
      },
    }, client);
    t.after(session.close);
    const call = (action: string, args: Record<string, unknown>) => session.client.callTool(specialistCall(client,
      "yaaif_scenario_admin", action, "yaaif_agent_spec_" + action, { spec_id: "spec", kind, ...args }));
    const receipt = (await call("file_put", { content })).structuredContent!;
    const expected = { expected_file_id: (receipt.file as {file_id: string}).file_id, expected_sha256: receipt.draft_sha256 };
    assert.equal((await call("file_read", {})).structuredContent?.content, content);
    assert.notEqual((await call("file_read", expected)).isError, true);
    stored = content.trimEnd();
    assert.match(JSON.stringify((await call("file_read", expected)).content), /bytes differ/);
    stored = content;
    id = "two";
    assert.match(JSON.stringify((await call("file_read", expected)).content), /file ID differs/);
    assert.equal(downloads, 3);
    id = "one"; swap = true;
    assert.match(JSON.stringify((await call("file_read", expected)).content), /changed during download/);
  }
});

test("Scenario download uses agent-service authorization, enforces the byte limit and pins the tenant", async t => {
  const path = "/api/agent-specs/demo/files/estimate_timeline/download";
  const bytes = Buffer.from("draft\r\n", "utf8");
  let tenant = "tenant", requests = 0;
  const backend = createServer((req, res) => {
    requests++;
    assert.equal(req.url, path);
    assert.equal(req.headers.authorization, "Bearer fixture");
    assert.equal(req.headers["x-tenant-id"], "tenant");
    res.end(bytes);
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    backend.closeAllConnections();
    await new Promise<void>(resolve => backend.close(() => resolve()));
  });
  const cfg = { agentBaseUrl: `http://127.0.0.1:${(backend.address() as AddressInfo).port}`, apiBaseUrl: "http://unused.invalid" } as Config;
  const api = new ApiClient(cfg, { accessToken: async () => ({ token: "fixture", session: { tenant_id: tenant, subject: "user" } }) } as AuthClient);
  const opts = { expectedContext: { profile: "default", tenant, subject: "user", origin: cfg.apiBaseUrl + "|" + cfg.agentBaseUrl } };
  assert.deepEqual(await api.agentBytes(path, bytes.length, opts), bytes);
  await assert.rejects(api.agentBytes(path, bytes.length - 1, opts), /download limit/);
  tenant = "other";
  await assert.rejects(api.agentBytes(path, bytes.length, opts), /changed/i);
  assert.equal(requests, 2);
});

test("key creation and rotation reveal the one-time value only on explicit request", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const secret = "fixture-one-time-value";
    const session = await openServer({}, { apiJSON: async (_method, _path, body) => {
      assert.ok(!Object.hasOwn(body as object, "reveal_plaintext"));
      return { key: { id: "k" }, binding_hints: { credential_id: "c" }, plaintext_key: secret };
    } }, client);
    t.after(session.close);
    for (const action of ["create", "rotate"]) {
      for (const reveal of [undefined, false, true]) {
        const args = action === "create" ? { name: "demo", scopes: ["files:read"] } : { key_id: "k" };
        const result = await session.client.callTool(specialistCall(client, "yaaif_api_keys", action, "yaaif_api_key_" + action,
          { ...args, reveal_plaintext: reveal }));
        assert.notEqual(result.isError, true);
        for (const output of [result.content, result.structuredContent]) {
          assert.equal(JSON.stringify(output).includes(secret), reveal === true);
          assert.ok(JSON.stringify(output).includes("credential_id"));
        }
      }
    }
  }
});

test("invalid approval decisions fail dry-run and execution before claim", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const requests: string[] = [];
    const session = await openServer({}, { approvalJSON: async (_method, path, body) => {
      requests.push(path);
      if (path.endsWith("/decide")) assert.equal((body as {decision:string}).decision, "approve");
      return {};
    } }, client);
    t.after(session.close);
    const decide = (decision: string) => specialistCall(client, "yaaif_operations", "decide", "yaaif_approval_task_decide",
      { task_id: "t", decision, claim_first: true });
    const invalid = decide("approev");
    const dry = await session.client.callTool(specialistCall(client, "yaaif_plans", "dry_run", "yaaif_plan_dry_run",
      { actions: [{ tool: invalid.name, arguments: invalid.arguments }] }));
    assert.equal(dry.isError, true);
    assert.equal((await session.client.callTool(invalid)).isError, true);
    assert.deepEqual(requests, []);
    assert.notEqual((await session.client.callTool(decide(" APPROVE "))).isError, true);
    assert.deepEqual(requests, ["/api/approval/tasks/t/claim", "/api/approval/tasks/t/decide"]);
  }
});

test("Scenario replacement and deletion send the reviewed file ID", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const requests: unknown[] = [];
    const session = await openServer({}, { agentJSON: async (method, path, body) => {
      requests.push({ method, path, body });
      throw new Error("409 the linked document changed");
    } }, client);
    t.after(session.close);
    const call = (action: string, args: Record<string, unknown>) => session.client.callTool(specialistCall(client,
      "yaaif_scenario_admin", action, "yaaif_agent_spec_" + action, { spec_id: "s", kind: "functional_spec", ...args }));
    assert.equal((await call("file_put", { content: "reviewed", expected_file_id: "old", create_only: true })).isError, true);
    assert.equal((await call("file_delete", {})).isError, true);
    assert.equal((await call("file_put", { content: "reviewed", expected_file_id: "old" })).isError, true);
    assert.equal((await call("file_delete", { expected_file_id: "old" })).isError, true);
    const path = "/api/agent-specs/s/files/functional_spec/current";
    assert.deepEqual(requests, [
      { method: "PUT", path, body: { kind: "functional_spec", expected_file_id: "old", content: "reviewed" } },
      { method: "DELETE", path: path + "?expected_file_id=old", body: undefined },
    ]);
  }
});

test("Scenario document receipts pin upload, unlink and metadata verification to the reviewed tenant", async t => {
  const kind = "functional_spec";
  const content = "# Confirmed document\n";
  let tenant = "tenant";
  let writes = 0;
  let linked: {kind: string; file_id: string; title: string; filename: string} | undefined;
  let docLookups = 0;
  const session = await openServer({}, {
    agentJSON: async (method, _path, _body, opts) => {
      assert.equal(opts?.expectedContext?.tenant, "tenant");
      if (method === "GET") {
        docLookups++;
        return {files: linked ? [linked] : []};
      }
      assert.equal(opts?.retryStaleSocket, false);
      writes++;
      if (method === "PUT") {
        linked = {kind, file_id: "doc", title: "Functional Spec", filename: "Functional-Spec.md"};
        throw new Error("response lost");
      }
      linked = undefined;
      return {deleted: true};
    },
    agentBytes: async () => Buffer.from(content),
  }, "opencode", {}, undefined, () => tenant);
  t.after(session.close);
  const call = (action: string, args: Record<string, unknown>) => session.client.callTool(specialistCall("opencode",
    "yaaif_scenario_admin", action, "", {spec_id: "spec", kind, ...args}));
  const list = await session.client.callTool({name: "yaaif_agent_spec_files_list", arguments: {spec_id: "spec"}});
  const expected_scope = list.structuredContent?.expected_scope;
  tenant = "other";
  assert.equal((await call("file_put", {content, expected_scope})).isError, true);
  assert.equal((await call("file_delete", {expected_file_id: "doc", expected_scope})).isError, true);
  assert.equal(writes, 0);
  tenant = "tenant";
  const upload = await call("file_put", {content, expected_scope, title: " Functional Spec ", filename: "draft/Functional Spec"});
  const [verify] = upload.structuredContent!.next_calls as ToolCall[];
  tenant = "other";
  assert.equal((await session.client.callTool(verify)).isError, true);
  assert.equal(docLookups, 1);
  tenant = "tenant";
  linked!.title = "Different title";
  assert.match(JSON.stringify((await session.client.callTool(verify)).content), /title or filename differs/);
  linked!.title = "Functional Spec";
  linked!.filename = "Different.md";
  assert.equal((await session.client.callTool(verify)).isError, true);
  linked!.filename = "Functional-Spec.md";
  assert.notEqual((await session.client.callTool(verify)).isError, true);
  const unlink = await call("file_delete", {expected_file_id: "doc", expected_scope});
  const [checkAbsent] = unlink.structuredContent!.next_calls as ToolCall[];
  assert.equal((await session.client.callTool(checkAbsent)).structuredContent?.linked, false);
  assert.equal(writes, 2);
});

test("source test installs use a conditional upload and dispatch only the reviewed archive", async t => {
  const runId = "55555555-5555-4555-8555-555555555555";
  const archive = Buffer.from("test build archive");
  const digest = createHash("sha256").update(archive).digest("hex");
  const artifact = { platform: "linux", sha256: digest, entrypoint: "server", archive_format: "zip" };
  const commit = "a".repeat(40);
  const pack = { id: "pkg", revision: 4, capabilities: [], timeout_seconds: 60, env_template: {}, tool_key: "mcp-preview-" + runId, version: "0.0.0-preview", git_commit_sha: commit, interpreter: "node", command_args: ["--stdio", "server"] };
  const run = { id: runId, commit, runtime: "stdio", state: "artifact_ready", platform: "linux", artifact_sha256: digest,
    archive_format: "zip", artifact_name: "test.zip", entrypoint: "server" };
  for (const mode of ["new", "create-race", "reuse", "different", "wrong-format", "wrong-args", "wrong-interpreter", "explicit-empty", "race-same", "race-other", "dispatch-conflict"]) {
    const requested = mode === "explicit-empty" ? { interpreter: "", command_args: [] } : { interpreter: "node", command_args: ["--stdio", "server"] };
    let reads = 0, searches = 0, uploads = 0, installs = 0;
    const session = await openServer({}, {
      apiJSON: async (method, path, _body, opts) => {
        assert.equal(opts?.expectedContext?.tenant, "tenant");
        if (path === "/api/mcp-source-builds/" + runId) return run;
        if (path.includes("tool-packages?")) return { items: mode === "new" || (mode === "create-race" && searches++ === 0) ? [] : [pack] };
        if (path === "/api/desktop/tool-packages" && mode === "create-race") throw new ApiHttpError("package exists", 409);
        if (path === "/api/desktop/tool-packages" && method === "POST") return { ...pack, artifacts: [] };
        assert.equal(path, "/api/desktop/tool-packages/pkg");
        const competing = ++reads > 1;
        const same = mode === "reuse" || mode === "dispatch-conflict" || (competing && mode === "race-same");
        if (mode === "wrong-args") return { ...pack, command_args: ["server", "--stdio"], artifacts: [artifact] };
        if (mode === "wrong-interpreter" || mode === "explicit-empty") return { ...pack, interpreter: "python", artifacts: [artifact] };
        if (mode === "wrong-format") return { ...pack, artifacts: [{ ...artifact, archive_format: "tar" }] };
        return { ...pack, artifacts: same ? [artifact] : mode === "different" || competing ? [{ ...artifact, sha256: "b".repeat(64) }] : [] };
      },
      apiBytes: async () => archive,
      apiForm: async (method, path, fields, file) => {
        uploads++;
        assert.equal(method, "PUT");
        assert.equal(path, "/api/desktop/tool-packages/pkg/revisions/4/artifacts/linux");
        assert.deepEqual(fields, { platform: "linux", archive_format: "zip", entrypoint: "server",
          previous_sha256: "absent", expected_package_version: pack.version });
        assert.deepEqual(file.body, archive);
        if (mode.startsWith("race-")) throw new ApiHttpError("archive changed", 409);
        return artifact;
      },
      controlPlaneJSON: async (method, path, body, opts) => {
        installs++;
        assert.equal(method, "POST");
        assert.equal(path, "/api/desktop/tool-packages/pkg/install-reviewed-operation");
        assert.deepEqual(body, { operation_id: runId, expected_env_template: {}, expected_capabilities: [], expected_timeout_seconds: 60, worker_id: "test-worker", platform: "linux", expected_sha256: digest, expected_entrypoint: "server", expected_archive_format: "zip", expected_version: pack.version, expected_interpreter: "node", expected_command_args: ["--stdio", "server"] });
        assert.equal(opts?.retryStaleSocket, false);
        if (mode === "dispatch-conflict") throw new ApiHttpError("changed", 409, { error_code: "artifact_conflict", observed: { ...artifact, version: pack.version, package_id: pack.id, interpreter: "other", command_args: [], download_url: "omitted" } });
        return { run_id: "queued" };
      },
    });
    t.after(session.close);
    const result = await session.client.callTool({ name: "yaaif_mcp", arguments: { action: "source_install_test",
      arguments: { run_id: runId, worker_id: "test-worker", ...requested, confirm: true } } });
    const rejected = ["different", "wrong-format", "wrong-args", "wrong-interpreter", "explicit-empty", "race-other", "dispatch-conflict"].includes(mode);
    assert.equal(result.isError === true, rejected, mode + ": " + JSON.stringify(result.content));
    if (rejected) {
      const receipt = result.structuredContent!;
      assert.equal(receipt.code, "artifact_conflict");
      assert.equal((receipt.reviewed as typeof artifact).sha256, digest);
      assert.ok(receipt.observed);
      if (mode === "dispatch-conflict") {
        assert.equal((receipt.observed as typeof pack).interpreter, "other");
        assert.ok(!JSON.stringify(receipt).includes("download_url"));
      }
      const [refresh] = receipt.next_calls as ToolCall[];
      assert.equal(refresh.name, "yaaif_mcp");
      assert.equal(refresh.arguments.action, "source_test_package_status");
      assert.notEqual((await session.client.callTool(refresh)).isError, true);
    }
    assert.equal(uploads, ["new", "create-race", "race-same", "race-other"].includes(mode) ? 1 : 0);
    assert.equal(installs, ["different", "wrong-format", "wrong-args", "wrong-interpreter", "explicit-empty", "race-other"].includes(mode) ? 0 : 1);
  }
});

test("a committed binding with a failed apply returns the saved mapping and a read-only status call", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const paths: string[] = [];
    let committed = false;
    const session = await openServer({}, { apiJSON: async (method, path) => {
      paths.push(method + " " + path);
      if (method === "PUT") throw new ApiHttpError("could not apply", 502,
        { error_code: committed ? "binding_saved_apply_failed" : "unavailable" });
      return { id: "d", phase: "pending" };
    } }, client);
    t.after(session.close);
    const call = specialistCall(client, "yaaif_api_keys", "bind_deployment", "yaaif_api_key_bind_deployment",
      { deployment_id: "d", credential_id: "key", env_name: "TEST_KEY", redeploy: true });
    const before = await session.client.callTool(call);
    assert.equal(before.isError, true);
    assert.equal(before.structuredContent!.partial_success, undefined);
    committed = true;
    const after = await session.client.callTool(call);
    assert.equal(after.isError, true);
    const receipt = after.structuredContent!;
    assert.equal(receipt.partial_success, true);
    assert.deepEqual(receipt.completed_steps, ["bind"]);
    assert.equal(receipt.failed_step, "apply");
    assert.deepEqual(receipt.binding, { env_name: "TEST_KEY", credential_id: "key", credential_key: "api_key" });
    const [status] = receipt.next_calls as ToolCall[];
    assert.notEqual((await session.client.callTool(status)).isError, true);
    assert.deepEqual(paths, ["PUT /api/mcp-deployments/d/secret-env-binding", "PUT /api/mcp-deployments/d/secret-env-binding", "GET /api/mcp-deployments/d"]);
  }
});

async function dropWriteResponses(t: import("node:test").TestContext) {
  const writes: string[] = [];
  const backend = createServer((req, res) => {
    if (req.method === "POST") {
      writes.push(req.url!);
      req.resume();
      req.once("end", () => req.socket.destroy());
    } else {
      res.setHeader("Content-Type", "application/json");
      res.end(req.url?.split("?")[0] === "/api/mcp-deployments/dep" ? '{"id":"dep"}' : "{}");
    }
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  t.after(() => { backend.closeAllConnections(); backend.close(); });
  const apiBaseUrl = `http://127.0.0.1:${(backend.address() as AddressInfo).port}`;
  const api = new ApiClient({apiBaseUrl} as Config,
    { accessToken: async () => ({ token: "fixture", session: { tenant_id: "tenant", subject: "user" } }) } as AuthClient);
  return {api, writes, apiBaseUrl};
}

test("key create and rotate send one POST after a lost response and return callable metadata checks", async t => {
  const {api, writes} = await dropWriteResponses(t);
  for (const client of ["cursor", "opencode"] as const) {
    const session = await openServer({}, { apiJSON: api.apiJSON.bind(api) }, client);
    t.after(session.close);
    for (const action of ["create", "rotate"]) {
      await api.apiJSON("GET", "/api/mcp-platform-keys");
      const before = writes.length;
      const result = await session.client.callTool(specialistCall(client, "yaaif_api_keys", action, "yaaif_api_key_" + action,
        action === "create" ? { name: "test", scopes: ["ambient:read"] } : { key_id: "k" }));
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent?.outcome, "unknown");
      const [check] = result.structuredContent!.next_calls as ToolCall[];
      assert.notEqual((await session.client.callTool(check)).isError, true);
      assert.equal(writes.length, before + 1);
    }
  }
});

test("source release receipts lead to the persisted deployment for a named target", async t => {
  const run_id = "00000000-0000-4000-8000-000000000001";
  const deployment_id = "00000000-0000-4000-8000-000000000002";
  const commit = "c".repeat(40);
  for (const client of ["opencode", "cursor"] as const) {
    const methods: string[] = [];
    const session = await openServer({}, { apiJSON: async (method, path, _body, opts) => {
      methods.push(method);
      if (method === "POST") {
        assert.equal(path, `/api/mcp-source-builds/${run_id}/release`);
        assert.equal(opts?.retryStaleSocket, false);
        throw new ApiHttpError("upstream", 502, { error_code: "release_saved_apply_failed", partial_success: true,
          run_id, deployment_id, commit, operation_id: promotionOperation });
      }
      assert.equal(path, `/api/mcp-deployments/${deployment_id}?operation_id=${promotionOperation}`);
      return { id: deployment_id, name: "new-target", managed_source_commit: commit, phase: "pending" };
    } }, client);
    t.after(session.close);
    const args = { run_id, operation_id: promotionOperation, expected_commit: commit, deployment_name: "new-target", expected_scope: fixtureSourceScope, confirm: true };
    const reply = await session.client.callTool(client === "cursor" ? { name: "yaaif_mcp_source_deploy", arguments: args }
      : { name: "yaaif_mcp", arguments: { action: "source_deploy", arguments: args } });
    assert.equal(reply.isError, true);
    assert.equal(reply.structuredContent?.partial_success, true);
    assert.equal(reply.structuredContent?.deployment_id, deployment_id);
    assert.equal(reply.structuredContent?.commit, commit);
    const [next] = reply.structuredContent!.next_calls as ToolCall[];
    assert.notEqual((await session.client.callTool(next)).isError, true);
    assert.deepEqual(methods, ["POST", "GET"]);
  }
});

test("desktop dispatch preserves a prior archive review and returns a scoped run-history call", async t => {
  const id = "11111111-1111-1111-1111-111111111111";
  const operation_id = "b38efdf9-4227-465a-b120-7b2cdc6cbb93";
  const artifact = { platform: "linux", entrypoint: "server", archive_format: "zip", sha256: "b".repeat(64) };
  const pack = { env_template:{}, capabilities:["mcp"], timeout_seconds:60,id, tool_key: "reports", version: "2", interpreter: "", command_args: null, artifacts: [artifact] };
  const reviewed = { ...pack, interpreter: "node", command_args: ["--stdio"], artifacts: [{ ...artifact, sha256: "a".repeat(64) }] };
  const run = { id: "job", worker_id: "B", status: "completed",
    payload: { operation_id, dispatch_type: "tool_install", package_id: id, version: "2", download_url: "secret-url" },
    result: { skipped: true, installed_version: "1", installed_source: "local_override", token: "secret-result" } };
  for (const client of ["opencode", "cursor"] as const) {
    const requests: string[] = [];
    const session = await openServer({}, {
      apiJSON: async () => pack,
      controlPlaneJSON: async (method, path, body, opts) => {
        requests.push(path);
        assert.equal(opts?.expectedContext?.tenant, "tenant");
        if (method === "POST") {
          assert.equal(path, `/api/desktop/tool-packages/${id}/install-reviewed-operation`);
          assert.deepEqual(body, { operation_id,expected_env_template:{},expected_capabilities:["mcp"],expected_timeout_seconds:60, worker_id: "B", platform: "linux", expected_version: "2", expected_sha256: reviewed.artifacts[0].sha256,
            expected_archive_format: "zip", expected_entrypoint: "server", expected_interpreter: "node", expected_command_args: ["--stdio"] });
          throw new ApiHttpError("archive changed", 409, { error_code: "artifact_conflict" });
        }
        assert.equal(method, "GET");
        const url = new URL(path, "https://fixture.invalid");
        if (url.pathname.endsWith("/job")) return run;
        assert.equal(url.pathname, "/api/desktop/runs");
        assert.equal(url.searchParams.get("worker_id"), "B");
        assert.equal(url.searchParams.get("q"), id);
        assert.equal(url.searchParams.get("operation_id"),operation_id);
        assert.equal(url.searchParams.get("dispatch_type"), "tool_install");
        assert.equal(url.searchParams.get("progress_view"), "summary");
        if (url.searchParams.get("offset") === "3") return { items: [run], pagination: { has_more: false } };
        return { items: [{ ...run, worker_id: "C" }, { ...run, payload: { ...run.payload, package_id: id + "-other" } },
          { ...run, payload: { ...run.payload, dispatch_type: "tool_remove" } }], pagination: { has_more: true, next_offset: 3 } };
      },
    }, client);
    t.after(session.close);
    const call = (action: string, args: Record<string, unknown>) =>
      session.client.callTool(specialistCall(client, "yaaif_desktop", action, "yaaif_desktop_" + action, args));
    const receipt = await call("tool_package_upgrade", { operation_id, package_id: id, worker_ids: ["B", "C"], platform: "linux", reviewed_package: reviewed });
    assert.equal(receipt.structuredContent?.code, "artifact_conflict");
    assert.deepEqual(receipt.structuredContent?.unattempted_worker_ids, ["C"]);
    const [history] = receipt.structuredContent!.next_calls as ToolCall[];
    const first = await session.client.callTool(history);
    assert.deepEqual(first.structuredContent?.runs, []);
    assert.equal(first.structuredContent?.next_offset, 3);
    const next = await call("tool_package_run_history", { operation_id,worker_id: "B", dispatch_type: "tool_install", package_id: id, offset: 3 });
    const [summary] = next.structuredContent!.runs as Array<Record<string, unknown>>;
    assert.equal(next.structuredContent?.has_more, false);
    assert.equal(summary.installed_version, "1");
    assert.equal(summary.installed_source, "local_override");
    assert.equal(summary.installed, null);
    const detail = await call("tool_package_run_history", { run_id: "job" });
    assert.deepEqual(detail.structuredContent?.run, summary);
    assert.doesNotMatch(JSON.stringify(detail), /secret-url|secret-result/);
    const count = requests.length;
    for (const args of [{}, { run_id: "job", worker_id: "B" }, { run_id: "job", offset: 1 }]) {
      assert.equal((await call("tool_package_run_history", args)).isError, true);
    }
    assert.equal(requests.length, count);
  }
});

test("desktop agents can refresh a stale registry write without deleting a replacement", async t => {
  const id = "11111111-1111-4111-8111-111111111111";
  for (const client of ["opencode", "cursor"] as const) {
    let revision = 3;
    const writes: string[] = [];
    const session = await openServer({}, { apiJSON: async (method, path) => {
      if (method === "GET") return { id, version: "1", revision };
      writes.push(path);
      assert.equal(path, `/api/desktop/tool-packages/${id}/revisions/3`);
      revision++;
      throw new ApiHttpError("revision changed", 409);
    } }, client);
    t.after(session.close);
    const call = (action: string, args: Record<string,unknown>) =>
      session.client.callTool(specialistCall(client, "yaaif_desktop", action, "yaaif_desktop_" + action, args));
    const result = await call("tool_package_delete", {package_id:id, expected_revision:3});
    assert.equal(result.structuredContent?.code, "registry_conflict");
    const [refresh] = result.structuredContent!.next_calls as ToolCall[];
    const latest = await session.client.callTool(refresh);
    assert.equal((latest.structuredContent?.package as {revision:number}).revision,4);
    const stale = await call("tool_package_update", {package_id:id, expected_revision:3, description:"old"});
    assert.equal(stale.structuredContent?.code,"registry_conflict");
    assert.equal(writes.length,1);
  }
});

test("desktop batch recovery rejects mismatched tenant reads and retries", async t => {
  let tenant = "tenant";
  const id = "b4dbf5e2-199f-4788-9704-43a3a23b6efc";
  const operation_id = "4defc2d4-86a9-47c3-b1ca-7e10d9d9dd9f";
  const pack = {id, tool_key: "reports", version:"2", interpreter:"node", command_args:[], env_template:{},
    capabilities:["mcp"], timeout_seconds:60, artifacts:[{platform:"linux", archive_format:"zip", entrypoint:"server", sha256:"a".repeat(64)}]};
  const writes: string[] = [];
  let historyReads = 0;
  let interrupt = true;
  const session = await openServer({}, {
    apiJSON: async () => pack,
    controlPlaneJSON: async (method, _path, body, opts) => {
      assert.equal(opts?.expectedContext?.tenant, "tenant");
      if (method === "GET") {
        historyReads++;
        return {items: []};
      }
      const {worker_id, operation_id: sent} = body as {worker_id: string; operation_id: string};
      assert.equal(sent, operation_id);
      writes.push(worker_id);
      if (worker_id === "B" && interrupt) throw new Error("response lost");
      return {run_id: "job-" + worker_id};
    },
  }, "opencode", {}, undefined, () => tenant);
  t.after(session.close);
  const result = await session.client.callTool(specialistCall("opencode", "yaaif_desktop", "tool_package_install", "", {
    operation_id, package_id: id, worker_ids:["A","B","C"], platform:"linux", reviewed_package: pack,
  }));
  assert.equal(result.structuredContent?.failed_worker?.outcome, "unknown");
  const [history] = result.structuredContent!.next_calls as ToolCall[];
  const retry = result.structuredContent!.retry_dispatch as ToolCall;
  tenant = "other";
  assert.equal((await session.client.callTool(history)).isError, true);
  assert.equal((await session.client.callTool(retry)).isError, true);
  assert.equal(historyReads, 0);
  assert.deepEqual(writes, ["A", "B"]);
  tenant = "tenant";
  assert.notEqual((await session.client.callTool(history)).isError, true);
  interrupt = false;
  assert.notEqual((await session.client.callTool(retry)).isError, true);
  assert.deepEqual(writes, ["A", "B", "B", "C"]);
});

test("a recreated tool key cannot inherit a registry review for update, publish or delete", async t => {
  const expected_package_id = "11111111-1111-4111-8111-111111111111";
  const replacement = {id: "22222222-2222-4222-8222-222222222222", tool_key: "reports", version: "1", revision: 1};
  const dir = await mkdtemp(join(tmpdir(), "registry-review-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  await writeFile(join(dir, "stdio-server.js"), "export {};");
  await writeFile(join(dir, "package.json"), JSON.stringify({name:"reports", version:"1"}));
  for (const client of ["opencode", "cursor"] as const) {
    const writes: string[] = [];
    const session = await openServer({}, {apiJSON: async (method,path) => {
      if (method !== "GET") writes.push(method);
      return path.includes("?") ? {items:[replacement]} : replacement;
    }},client);
    t.after(session.close);
    const review = {package_id:"reports", package_version:"1", expected_revision:1, expected_package_id};
    for (const [action, extra] of [
      ["tool_package_delete", {}], ["tool_package_update", {description:"earlier review"}],
      ["tool_package_publish", {source_dir:dir, platform:"linux", skip_artifact:true, mode:"update"}],
    ] as const) {
      const result = await session.client.callTool(specialistCall(client, "yaaif_desktop", action, "yaaif_desktop_"+action, {...review,...extra}));
      assert.equal(result.structuredContent?.code, "registry_conflict");
    }
    assert.deepEqual(writes, []);
  }
});

test("both desktop clients surface the current workers after a stale mapping clear", async t => {
  for (const client of ["cursor","opencode"] as const) {
    const mapping = {skill_id:"team/skill", revision:9, worker_ids:["B"]};
    const session = await openServer({}, { controlPlaneJSON: async (method,path,body) => {
      assert.equal(path,"/api/desktop/skill-mappings-reviewed/team%2Fskill");
      assert.equal(method,"PUT");
      assert.deepEqual(body,{worker_ids:[],expected_revision:8});
      throw new ApiHttpError("mapping changed",409,{error_code:"mapping_conflict",mapping});
    } },client);
    t.after(session.close);
    const receipt = await session.client.callTool(specialistCall(client,"yaaif_desktop","skill_mapping_delete","yaaif_desktop_skill_mapping_delete",
      {skill_id:"team/skill",expected_revision:8}));
    assert.equal(receipt.structuredContent?.code,"mapping_conflict");
    assert.deepEqual(receipt.structuredContent?.mapping,mapping);
  }
});

test("uninstall retries recover an exact recorded operation without re-reading the registry", async t => {
  const package_id = "11111111-1111-4111-8111-111111111111";
  const operation_id = "22222222-2222-4222-8222-222222222222";
  const args = {package_id, operation_id, tool_key:"reports", version:"1", worker_id:"B"};
  const session = await openServer({}, {
    apiJSON: async () => {throw new Error("registry no longer available");},
    controlPlaneJSON: async (method,path) => {
      assert.equal(method,"GET");
      assert.equal(new URL(path,"http://fixture").searchParams.get("operation_id"),operation_id);
      return {items:[{id:"saved",worker_id:"B",status:"completed",payload:{operation_id,package_id,dispatch_type:"tool_remove",reviewed_tool_key:"reports",version:"1"}}]};
    },
  });
  t.after(session.close);
  const call = (version:string) => session.client.callTool({name:"yaaif_desktop",arguments:{action:"tool_package_uninstall",arguments:{...args,version}}});
  const recovered = await call("1");
  assert.deepEqual(recovered.structuredContent?.jobs,[{worker_id:"B",run_id:"saved",result:{run_id:"saved",status:"completed",replayed:true}}]);
  assert.equal((await call("2")).structuredContent?.code,"operation_conflict");
});

test("worker mapping rejects blank IDs and reports the saved count", async t => {
  for (const client of ["opencode","cursor"] as const) {
    let writes = 0;
    const session = await openServer({}, {controlPlaneJSON: async (_method,_path, body) => {
      writes++;
      const {worker_ids} = body as {worker_ids:string[]};
      return {skill_id:"s",worker_ids:[...new Set(worker_ids)],revision:3};
    }},client);
    t.after(session.close);
    const set = (worker_ids:string[]) => session.client.callTool(specialistCall(client,"yaaif_desktop","skill_mapping_set",
      "yaaif_desktop_skill_mapping_set",{skill_id:"s",expected_revision:2,worker_ids}));
    for (const invalid of [[" "],["A",""]]) assert.equal((await set(invalid)).isError,true);
    assert.equal(writes,0);
    const saved = await set(["A"," A "]);
    assert.match(JSON.stringify(saved.content),/to 1 worker/);
    assert.match(JSON.stringify((await set([])).content),/to 0 worker/);
    assert.equal(writes,2);
  }
});

test("source test install recovers a lost dispatch response with the original worker run", async t => {
  const run_id = "55995599-5555-4555-8555-555555555555";
  const operation_id = "aae1c309-272a-47a0-b4a8-a09dd81be005";
  const worker_id = "worker-a";
  const archive = Buffer.from("test archive");
  const sha256 = createHash("sha256").update(archive).digest("hex");
  const artifact = { platform: "linux", entrypoint: "server", archive_format: "zip", sha256 };
  const version = "0.0.0-preview";
  const tool_key = "mcp-preview-" + run_id;
  const pkg = { id: "pkg", tool_key, version, interpreter: "node", command_args: [], timeout_seconds: 30,
    capabilities: [], env_template: {}, git_commit_sha: "abc", artifacts: [artifact] };
  const known = new Map<string, string>();
  const session = await openServer({}, {
    apiJSON: async (method, path) => {
      assert.equal(method, "GET");
      assert.equal(known.size, 0, "replay should bypass the expired build and archive");
      if (path.endsWith(run_id)) return { ...artifact, id: run_id, artifact_sha256: sha256, commit: "abc", runtime: "stdio", state: "artifact_ready" };
      return path.includes("?") ? { items: [pkg] } : pkg;
    },
    apiBytes: async () => archive,
    controlPlaneJSON: async (method, path, body) => {
      if (method === "GET") {
        const query = new URL(path, "http://fixture").searchParams;
        assert.equal(query.get("operation_id"), operation_id);
        assert.equal(query.get("worker_id"), worker_id);
        return {items: known.has(operation_id) ? [{ id: known.get(operation_id), worker_id, status: "queued",
          payload: { operation_id, dispatch_type: "tool_install", tool_key, version, package_id: pkg.id, sha256, interpreter: "node", env: { omit: "private" } } }] : []};
      }
      assert.ok(path.endsWith("/install-reviewed-operation"));
      const request = body as {operation_id: string; worker_id: string};
      assert.deepEqual([request.operation_id, request.worker_id], [operation_id, worker_id]);
      if (known.has(operation_id)) return { run_id: known.get(operation_id), replayed: true };
      known.set(operation_id, "accepted-run");
      throw new Error("lost response");
    },
  });
  t.after(session.close);
  const install = {name: "yaaif_mcp", arguments: {action: "source_install_test", arguments: {run_id, worker_id, operation_id, confirm: true}}};
  const first = await session.client.callTool(install);
  assert.equal(first.structuredContent?.outcome, "unknown");
  const [lookup] = first.structuredContent!.next_calls as ToolCall[];
  const status = await session.client.callTool(lookup);
  assert.deepEqual((status.structuredContent?.job as {run_id: string}).run_id, "accepted-run");
  assert.ok(!JSON.stringify(status).includes("private"));
  const replay = await session.client.callTool(install);
  assert.deepEqual(replay.structuredContent?.dispatch, {run_id: "accepted-run", replayed: true});
  for (const change of [{expected_sha256: "b".repeat(64)}, {expected_package_id: "different"}, {interpreter: "python"}]) {
    const changed = {...install.arguments, arguments: {...install.arguments.arguments, ...change}};
    assert.equal((await session.client.callTool({name: install.name, arguments: changed})).structuredContent?.code, "operation_conflict");
  }
  assert.equal(known.size, 1);
});

test("an unconfirmed initial strategy create offers read-only reconciliation on both clients", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    let failure: "disconnect" | "missing-id" | "gateway" = "disconnect";
    const calls: string[] = [];
    const session = await openServer({}, {approvalJSON: async (method, path, _body, opts) => {
      calls.push(method);
      if (method === "GET") return {items: []};
      assert.equal(path, "/api/approval/strategies");
      assert.equal(opts?.retryStaleSocket, false);
      if (failure === "disconnect") throw new Error("socket closed");
      if (failure === "gateway") throw new ApiHttpError("upstream error", 502);
      return {strategy: {}};
    }, agentJSON: async () => { throw new Error("unexpected Scenario write"); }}, client);
    t.after(session.close);
    for (failure of ["disconnect", "missing-id", "gateway"]) {
      calls.length = 0;
      const result = await session.client.callTool(specialistCall(client, "yaaif_access", "strategy_create", "yaaif_approval_strategy_create",
        {name: "Review", approver_email: "review@example.invalid", publish: true, spec_id: "spec", slot_key: "approval", spec_version: 1}));
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent?.outcome, "unknown");
      assert.equal(result.structuredContent?.failed_step, "create");
      const next = result.structuredContent!.next_calls as ToolCall[];
      assert.equal(next.length, 1);
      assert.notEqual((await session.client.callTool(next[0])).isError, true);
      assert.deepEqual(calls, ["POST", "GET"]);
    }
  }
});

test("tenant-default credential mapping writes require a revision and return the saved slot after a conflict", async t => {
  const mapping = {profile_name: "shared", slot_name: "token", credential_id: "current"};
  let writes = 0;
  const session = await openServer({}, {agentJSON: async (method, path, _body, opts) => {
    assert.equal(method, "PUT");
    assert.ok(path.endsWith("/credential-mappings"));
    assert.equal(opts?.headers?.["If-Match"], "2");
    assert.equal(opts?.retryStaleSocket, false);
    writes++;
    throw new ApiHttpError("stale", 409, {code: "profile_revision_conflict", current_revision: 3, current_mappings: [mapping]});
  }});
  t.after(session.close);
  const set = (args: Record<string, unknown>) => session.client.callTool({name: "yaaif_credentials",
    arguments: {action: "mapping_upsert", arguments: {server_id: "server", ...mapping, credential_id: "replacement", ...args}}});
  const missing = await set({});
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent?.next_calls[0].arguments.action, "server_get");
  assert.equal(writes, 0);
  const stale = await set({expected_revision: 2});
  assert.equal(stale.structuredContent?.current_revision, 3);
  assert.deepEqual(stale.structuredContent?.current_mappings, [mapping]);
  assert.equal(writes, 1);
});

test("a stale strategy publish preserves the current publication and offers a read-only refresh", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    let writes = 0;
    const session = await openServer({}, {approvalJSON: async (method, path, body, opts) => {
      if (method === "GET") return {strategy: {id: "reviewed", current_version: 3}};
      assert.ok(path.endsWith("/versions/2/publish-reviewed-draft"));
      assert.deepEqual(body, {expected_published_version: 1, expected_draft_revision: "a".repeat(64)});
      assert.equal(opts?.retryStaleSocket, false);
      writes++;
      throw new ApiHttpError("publication changed", 409, {code: "publication_conflict", current_published_version: 3});
    }}, client);
    t.after(session.close);
    const publish = extra => session.client.callTool(specialistCall(client, "yaaif_access", "strategy_publish", "yaaif_approval_strategy_publish",
      {strategy_id: "reviewed", version: 2, ...extra}));
    assert.equal((await publish({})).isError, true);
    assert.equal(writes, 0);
    const failure = await publish({expected_published_version: 1, expected_draft_revision: "a".repeat(64)});
    assert.equal(failure.structuredContent?.current_published_version, 3);
    assert.equal(failure.structuredContent?.code, "publication_conflict");
    const [refresh] = failure.structuredContent?.next_calls as ToolCall[];
    assert.notEqual((await session.client.callTool(refresh)).isError, true);
    assert.equal(writes, 1);
  }
});

test("credential mapping plans require the reviewed revision only for tenant-default slots", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const session = await openServer({}, {}, client);
    t.after(session.close);
    const mapping = {server_id: "s", profile_name: "p", slot_name: "slot", credential_id: "c"};
    const variants = [{}, {skill_id: " ", principal_id: ""}, {expected_revision: 1}, {skill_id: "skill"}, {principal_id: "user"}];
    const actions = variants.map(extra => {
      const call = specialistCall(client, "yaaif_credentials", "mapping_upsert", "yaaif_mcp_credential_mapping_upsert", {...mapping, ...extra});
      return {tool: call.name, arguments: call.arguments};
    });
    const result = await session.client.callTool(specialistCall(client, "yaaif_plans", "dry_run", "yaaif_plan_dry_run", {actions}));
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent?.checks.map(row => row.valid), [false, false, true, true, true]);
  }
});

test("credential creation dry-runs validate the full call and return only deferred input paths", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const session = await openServer({}, {}, client);
    t.after(session.close);
    const literal = "fixture-private-value";
    for (const valid of [true, false]) {
      const create = specialistCall(client, "yaaif_credentials", "create", "yaaif_credential_create",
        {kind: "custom", ...(valid && {display_name: "Connection"}), values: {"arbitrary-field": literal}});
      const action = {tool: (client === "opencode" ? "YAA_F_" : "") + create.name, arguments: create.arguments, note: "For " + literal};
      const result = await session.client.callTool(specialistCall(client, "yaaif_plans", "dry_run", "yaaif_plan_dry_run", {actions: [action]}));
      assert.equal(result.structuredContent?.checks[0].valid, valid);
      assert.doesNotMatch(JSON.stringify(result), /fixture-private-value|arbitrary-field/);
      const [safe] = result.structuredContent!.actions;
      assert.deepEqual(safe.required_inputs, [client === "opencode" ? "arguments.arguments.values" : "arguments.values"]);
    }
    assert.deepEqual(session.calls, []);
  }
});

test("Deploy can review and set a tenant-default mapping on its permitted MCP router", async t => {
  const methods: string[] = [];
  const session = await openServer({}, {agentJSON: async (method, path, body, opts) => {
    methods.push(method);
    if (method === "GET") {
      if (path.endsWith("/credential-profiles")) return {items: [{profile_name: "default", revision: 4}]};
      if (path.endsWith("/credential-mappings")) return {items: [{slot_name: "header", credential_id: "previous"}]};
      return {id: "s"};
    }
    assert.equal(path, "/api/mcp-tools/servers/s/credential-mappings");
    assert.equal(opts?.headers?.["If-Match"], "4");
    return body;
  }});
  t.after(session.close);
  const args = {server_id: "s", profile_name: "default", slot_name: "header", credential_id: "destination-id"};
  const call = (action, args) => session.client.callTool({name: "yaaif_mcp", arguments: {action, arguments: args}});
  const incomplete = await call("credential_mapping_upsert", args);
  assert.equal(incomplete.isError, true);
  const [refresh] = incomplete.structuredContent!.next_calls;
  assert.equal(refresh.name, "yaaif_mcp");
  const read = await session.client.callTool(refresh);
  assert.notEqual(read.isError, true);
  const revision = read.structuredContent!.credential_profiles[0].revision;
  assert.equal(read.structuredContent!.credential_mappings[0].credential_id, "previous");
  assert.deepEqual(methods, ["GET", "GET", "GET"]);
  const plan = await session.client.callTool({name: "yaaif_plans", arguments: {action: "dry_run", arguments: {actions: [
    {tool: "yaaif_mcp", arguments: {action: "credential_mapping_upsert", arguments: {...args, expected_revision: 4}}},
  ]}}});
  assert.equal(plan.structuredContent?.checks[0].valid, true);
  assert.notEqual((await call("credential_mapping_upsert", {...args, expected_revision: revision})).isError, true);
  assert.deepEqual(methods, ["GET", "GET", "GET", "PUT"]);
});

test("desktop callers distinguish discovery failures from unconfirmed live invocations", async t => {
  const serverId = "00000000-0000-4000-8000-000000000001";
  for (const client of ["opencode", "cursor"] as const) {
    let calls = 0;
    let closed = 0;
    let phase = "discovery";
    const session = await openServer({}, {
      apiJSON: async (method) => method === "POST" ? {tenant_id: "tenant", tenant_context: "fixture"} :
        {id: serverId, transport_type: "COMMAND", desktop_workers: [{worker_id: "w"}], tools: [{name: "run", remote_tool_name: "run", enabled: true}]},
      connectAgentMCP: async () => ({
        request: async () => {
          if (phase === "discovery") throw new Error("catalog offline");
          return {tools: [{name: "run"}]};
        },
        callTool: async () => {
          calls++;
          if (phase === "lost") throw new Error("fixture-private-argument");
          if (phase === "malformed") return {content: [null]};
          if (phase === "confirmed") return {
            content: [{type: "text", text: "Echo"}],
            structuredContent: {metadata: {desktop_worker_receipt: {
              worker_run_id: serverId, worker_id: "actual-worker", archive_sha256: "a".repeat(64),
            }}},
          };
          return {isError: true, content: [{type: "text", text: "Worker declined"}]};
        },
        close: async () => { closed++; },
      } as unknown as Client),
    }, client);
    t.after(session.close);
    const call = () => session.client.callTool(specialistCall(client, "yaaif_desktop", "mcp_tool_call", "yaaif_desktop_mcp_tool_call",
      {server_id: serverId, tool_name: "run", arguments: {text: "fixture-private-argument"}}));
    assert.equal((await call()).structuredContent?.outcome, "not_dispatched");
    assert.equal(calls, 0);
    for (phase of ["lost", "malformed"]) {
      const failure = await call();
      assert.equal(failure.structuredContent?.outcome, "unknown");
      assert.equal(failure.structuredContent?.server_id, serverId);
      assert.equal(failure.structuredContent?.tenant_id, "tenant");
      assert.deepEqual(failure.structuredContent?.candidate_worker_ids, ["w"]);
      assert.doesNotMatch(JSON.stringify(failure), /fixture-private-argument/);
    }
    phase = "response";
    assert.deepEqual((await call()).content, [{type: "text", text: "Worker declined"}]);
    phase = "confirmed";
    const echo = await call();
    const worker = {worker_run_id: serverId, worker_id: "actual-worker", archive_sha256: "a".repeat(64), tool_name: "run"};
    assert.deepEqual(echo.structuredContent?.worker_receipt, worker);
    assert.deepEqual(echo.content, [{type: "text", text: "Echo"},
      {type: "text", text: JSON.stringify({worker_receipt: worker})}]);
    assert.equal(calls, 4);
    assert.equal(closed, 5);
  }
});

test("a deferred credential plan can be revalidated while real calls still require values", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const writes = [];
    const session = await openServer({}, {apiJSON: async (_method, _path, body) => {writes.push(body); return {id: "credential"};}}, client);
    t.after(session.close);
    const create = args => specialistCall(client, "yaaif_credentials", "create", "yaaif_credential_create", args);
    const dryRun = actions => session.client.callTool(specialistCall(client, "yaaif_plans", "dry_run", "yaaif_plan_dry_run", {actions}));
    const fields = {kind: "custom", display_name: "Reviewed"};
    const call = create({...fields, values: {}});
    const tool = client === "opencode" ? "YAA_F_" + call.name : call.name;
    const first = await dryRun([{tool, arguments: call.arguments}]);
    assert.notEqual(first.isError, true);
    const [action] = first.structuredContent!.actions;
    const again = await dryRun([action]);
    assert.notEqual(again.isError, true);
    assert.deepEqual(again.structuredContent!.actions, [action]);
    assert.deepEqual(again.structuredContent!.checks, first.structuredContent!.checks);
    const missing = create({kind: "custom"});
    const declared = client === "opencode" ? "arguments.arguments.display_name" : "arguments.display_name";
    const invalid = await dryRun([{...action, arguments: missing.arguments, required_inputs: [...action.required_inputs, declared]}]);
    assert.equal(invalid.isError, true);
    assert.equal((await session.client.callTool(call)).isError, true);
    assert.equal((await session.client.callTool(create(fields))).isError, true);
    assert.equal((await session.client.callTool(create({...fields, values: {key: " "}}))).isError, true);
    assert.equal(writes.length, 0);
    assert.notEqual((await session.client.callTool(create({...fields, values: {value: "test-value"}}))).isError, true);
    assert.equal(writes.length, 1);
  }
});

test("Desktop can replace a cleared mapping using the revision from its exact skill lookup", async t => {
  const writes = [];
  const session = await openServer({}, {controlPlaneJSON: async (method, path, body) => {
    if (method === "GET") {
      assert.equal(path, "/api/desktop/skill-mappings?skill_id=team%2Freport");
      return {items: [], mapping: {skill_id: "team/report", revision: 6, worker_ids: []}};
    }
    assert.equal(path, "/api/desktop/skill-mappings-reviewed/team%2Freport");
    writes.push(body);
    return {skill_id: "team/report", revision: 7, worker_ids: ["worker"]};
  }});
  t.after(session.close);
  const call = (action, args) => session.client.callTool({name: "yaaif_desktop", arguments: {action, arguments: args}});
  const lookup = await call("skill_mappings_list", {skill_id: "team/report"});
  assert.deepEqual(lookup.structuredContent!.result.items, []);
  const revision = lookup.structuredContent!.result.mapping.revision;
  const saved = await call("skill_mapping_set", {skill_id: "team/report", worker_ids: ["worker"], expected_revision: revision});
  assert.equal(saved.structuredContent?.mapping.revision, 7);
  assert.deepEqual(writes, [{worker_ids: ["worker"], expected_revision: 6}]);
});

test("deployment registration and redeploy send one POST and reconcile lost responses through status", async t => {
  const {api, writes, apiBaseUrl} = await dropWriteResponses(t);
  for (const client of ["cursor", "opencode"] as const) {
    const session = await openServer({}, {apiJSON: api.apiJSON.bind(api)}, client, {apiBaseUrl});
    t.after(session.close);
    for (const action of ["register", "redeploy", "bind_deployment"]) {
      await api.apiJSON("GET", "/api/mcp-deployments/dep");
      const start = writes.length;
      const call = action === "bind_deployment"
        ? specialistCall(client, "yaaif_api_keys", action, "yaaif_api_key_bind_deployment",
          {deployment_id: "dep", credential_id: "fixture-id", redeploy: true})
        : specialistCall(client, "yaaif_deployments", action, "yaaif_mcp_deployment_" + action, {deployment_id: "dep"});
      const result = await session.client.callTool(call);
      assert.equal(result.isError, true);
      const receipt = result.structuredContent!;
      assert.equal(receipt.outcome, "unknown");
      if (action === "bind_deployment") {
        assert.deepEqual(receipt.completed_steps, ["bind"]);
        assert.equal(receipt.retry_redeploy, undefined);
      }
      const [check] = receipt.next_calls as ToolCall[];
      const expected_scope = {profile: "default", tenant: "tenant", origin: apiBaseUrl + "|undefined"};
      assert.deepEqual(check, specialistCall(client, "yaaif_deployments", "status", "yaaif_mcp_deployment_status",
        {deployment_id: "dep", expected_scope, attempt: {action: action === "register" ? "register" : "redeploy", operation_id: receipt.operation_id}}));
      assert.notEqual((await session.client.callTool(check)).isError, true);
      assert.deepEqual(writes.slice(start), ["/api/mcp-deployments/dep/" + (action === "register" ? "register" : "redeploy")]);
    }
  }
});

test("registration confirms the current controller condition before binding a Scenario", async t => {
  const condition = {type: "Registered", status: "True", observed_generation: 3, failure: false};
  const old = "47e6cef3-b651-46bb-9d8d-1101477a2e2e";
  const deployment = {id: "dep", external_mcp_server_id: "old-id", resource: {generation: 3, registration_operation_id: old},
    status: {observed_generation: 2, conditions: [condition], registered_operation_id: old}};
  const session = await openServer({}, {apiJSON: async (method, _path, body) => {
    if (method === "POST") deployment.resource.registration_operation_id = (body as {operation_id: string}).operation_id;
    return deployment;
  }});
  t.after(session.close);
  const slot = {spec_id: "s", slot_key: "slot", spec_version: 1};
  const call = (action: string, args = {}) => session.client.callTool({name: "yaaif_deployments",
    arguments: {action, arguments: {deployment_id: "dep", ...args}}});
  const requested = await call("register", slot);
  const [check] = requested.structuredContent!.next_calls as ToolCall[];
  assert.equal(requested.structuredContent?.registration_state, "pending");
  deployment.status.observed_generation = 3;
  condition.observed_generation = 2;
  assert.equal((await call("status")).structuredContent?.registration_state, "pending");
  assert.equal((await call("bind_scenario", {...slot, server_id: "old-id"})).isError, true);
  condition.observed_generation = 3;
  assert.equal((await session.client.callTool(check)).structuredContent?.registration_state, "pending");
  condition.status = "False";
  condition.failure = true;
  const failed = await session.client.callTool(check);
  assert.equal(failed.isError, true);
  assert.equal(failed.structuredContent?.registration_state, "failed");
  assert.deepEqual(session.calls, []);
  condition.status = "True";
  condition.failure = false;
  deployment.external_mcp_server_id = "confirmed-id";
  deployment.status.registered_operation_id = deployment.resource.registration_operation_id;
  assert.equal((await call("status")).structuredContent?.registration_state, "registered");
  const confirmed = await session.client.callTool(check);
  assert.equal(confirmed.structuredContent?.registration_state, "registered");
  const bound = await call("bind_scenario", {...slot, server_id: "confirmed-id", registration_operation_id: requested.structuredContent?.operation_id});
  assert.notEqual(bound.isError, true);
  assert.deepEqual(session.calls, [{method: "POST", path: "/api/agent-specs/s/bindings"}]);
});

test("redeploy confirmation requires the exact request and its observed generation", async t => {
  const unrelated = "47e6cef3-b651-46bb-9d8d-1101477a2e2e";
  const operation_id = "1347bd5c-1f58-4340-84a1-bd460a898066";
  const row = {id: "dep", phase: "running", desired_state: "running", resource: {generation: 2, redeploy_operation_id: unrelated},
    status: {observed_generation: 2, replicas: 1, ready_replicas: 1}};
  let posts = 0;
  const session = await openServer({}, {apiJSON: async (method, _path, body, opts) => {
    if (method === "POST") {
      assert.deepEqual(body, {operation_id});
      assert.equal(opts?.retryStaleSocket, false);
      posts++;
      throw new Error("response lost");
    }
    return row;
  }});
  t.after(session.close);
  const request = await session.client.callTool(specialistCall("opencode", "yaaif_deployments", "redeploy", "", {deployment_id: "dep", operation_id}));
  const [check] = request.structuredContent!.next_calls as ToolCall[];
  const state = async () => (await session.client.callTool(check)).structuredContent?.redeploy_state;
  assert.equal(await state(), "unconfirmed");
  row.resource.redeploy_operation_id = operation_id;
  row.resource.generation++;
  assert.equal(await state(), "unconfirmed");
  row.status.observed_generation++;
  assert.equal(await state(), "confirmed");
  row.resource.redeploy_operation_id = unrelated;
  assert.equal(await state(), "unconfirmed");
  assert.equal(posts, 1);
});

test("a lost promotion reply recovers the release target and verifies its running commit", async t => {
  const run_id = "00000000-0000-4000-8000-000000000001";
  const preview = "00000000-0000-4000-8000-000000000002";
  const target = "00000000-0000-4000-8000-000000000003";
  const commit = "c".repeat(40);
  for (const client of ["cursor", "opencode"] as const) {
    let writes = 0;
    let releaseId: string | undefined;
    let savedCommit = commit;
    let runningCommit = "a".repeat(40);
    let ready = false;
    let attemptState = "current";
    const session = await openServer({}, {apiJSON: async (method, path, body, opts) => {
      if (method === "POST") {
        assert.equal(path, `/api/mcp-source-builds/${run_id}/release`);
        assert.equal(opts?.retryStaleSocket, false);
        writes++;
        throw new Error("response lost");
      }
      if (path === `/api/mcp-source-builds/${run_id}?view=summary&promotion_operation_id=${promotionOperation}`) {
        return {id: run_id, commit, deployment_id: preview, release_deployment_id: target, state: "ready",
          promotion: releaseId ? {run_id, commit, deployment_id: releaseId, operation_id: promotionOperation} : null};
      }
      assert.equal(path, `/api/mcp-deployments/${target}?operation_id=${promotionOperation}`);
      return {id: target, name: "production", phase: "running", desired_state: "running",
        resource: {exists: true, generation: 1}, operation_attempt: {operation_id: promotionOperation, action: "deploy", generation: 1, state: attemptState},
        managed_source_commit: savedCommit, running_source_commit: runningCommit,
        status: {observed_generation: 1, replicas: 1, ready_replicas: Number(ready)}};
    }}, client);
    t.after(session.close);
    const reply = await session.client.callTool(specialistCall(client, "yaaif_mcp", "source_deploy", "yaaif_mcp_source_deploy",
      {run_id, deployment_id: target, operation_id: promotionOperation, expected_commit: commit,
        expected_definition_revision: promotionRevision, expected_scope: fixtureSourceScope, confirm: true}));
    assert.equal(reply.structuredContent?.outcome, "unknown");
    const [build] = reply.structuredContent.next_calls as ToolCall[];
    const readBuild = () => session.client.callTool(build);
    assert.equal((await readBuild()).structuredContent?.promotion_state, "not_recorded");
    for (releaseId of [preview, "00000000-0000-4000-8000-000000000004"]) {
      assert.equal((await readBuild()).isError, true);
    }
    releaseId = target;
    const recovered = (await readBuild()).structuredContent!;
    assert.equal(recovered.preview_deployment_id, preview);
    assert.equal((recovered.promotion as {deployment_id: string}).deployment_id, target);
    const [status] = recovered.next_calls as ToolCall[];
    assert.deepEqual(status, specialistCall(client, "yaaif_deployments", "status", "yaaif_mcp_deployment_status",
      {deployment_id: target, expected_source_commit: commit, attempt: {action: "deploy", operation_id: promotionOperation}, expected_scope: {profile: "default", tenant: "tenant", origin: "undefined|undefined"}}));
    const state = async () => (await session.client.callTool(status)).structuredContent?.release_state;
    assert.equal(await state(), "pending");
    ready = true;
    assert.equal(await state(), "pending");
    runningCommit = commit;
    savedCommit = "b".repeat(40);
    assert.equal(await state(), "unconfirmed");
    savedCommit = commit;
    assert.equal(await state(), "confirmed");
    attemptState = "superseded";
    assert.equal(await state(), "superseded");
    assert.equal(writes, 1);
  }
});

test("Access and Cursor disclose a generated user password only on an explicit successful handoff", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const secret = "fixture-issued-once";
    let status = 200;
    let matches = true;
    const session = await openServer({}, {apiJSON: async (method, path, body, opts) => {
      assert.equal(path, "/api/users");
      assert.equal(method, "POST");
      assert.equal(opts?.retryStaleSocket, false);
      assert.ok(!Object.hasOwn(body, "reveal_temporary_password"));
      if (status !== 200) throw new ApiHttpError(secret, status);
      return {id: "new-user", email: "reader@example.org", temporary_password: secret, role: matches ? "VIEWER" : "EDITOR", active: matches};
    }}, client);
    t.after(session.close);
    const create = (args: Record<string, unknown>) => session.client.callTool(specialistCall(client, "yaaif_access",
      "create", "yaaif_user_create", {name: "Reader", email: "reader@example.org", ...args}));
    for (const args of [{}, {reveal_temporary_password: false}]) {
      const result = await create(args);
      assert.notEqual(result.isError, true);
      assert.ok(!JSON.stringify(result).includes(secret));
    }
    const revealed = await create({reveal_temporary_password: true});
    assert.equal(revealed.structuredContent?.temporary_password, secret);
    assert.ok(!Object.hasOwn(revealed.structuredContent.user, "temporary_password"));
    matches = false;
    const mismatch = await create({reveal_temporary_password: true});
    assert.equal(mismatch.isError, true);
    assert.deepEqual(mismatch.structuredContent?.differing_fields, ["role", "active"]);
    assert.ok(!JSON.stringify(mismatch).includes(secret));
    matches = true;
    for (status of [400, 502]) {
      const result = await create({reveal_temporary_password: true});
      assert.equal(result.isError, true);
      assert.ok(!JSON.stringify(result).includes(secret));
    }
  }
});

test("ADMIN creation requires confirmation in planning and dispatch for both clients", async t => {
  for (const client of ["cursor", "opencode"] as const) {
    let writes = 0;
    const session = await openServer({}, {apiJSON: async (method, path) => {
      assert.equal(method, "POST");
      assert.equal(path, "/api/users");
      writes++;
      return {id: "admin-user", email: "admin@example.test", role: "ADMIN", active: true};
    }}, client);
    t.after(session.close);
    if (client === "opencode") {
      for (const operation of ["get", "create", "role_set"]) {
        const help = await session.client.callTool({name: "yaaif_access", arguments: {action: "help", operation}});
        assert.equal(help.structuredContent?.operation?.action, operation);
      }
    }
    const action = specialistCall(client, "yaaif_access", "create", "yaaif_user_create",
      {name: "New admin", email: "admin@example.test", role: " admin "});
    const dry = () => session.client.callTool(specialistCall(client, "yaaif_plans", "dry_run", "yaaif_plan_dry_run",
      {actions: [{tool: action.name, arguments: action.arguments}]}));
    assert.equal((await dry()).isError, true);
    assert.equal((await session.client.callTool(action)).isError, true);
    assert.equal(writes, 0);
    const input = client === "opencode" ? action.arguments.arguments : action.arguments;
    input.confirm_admin_grant = true;
    assert.notEqual((await dry()).isError, true);
    assert.notEqual((await session.client.callTool(action)).isError, true);
    assert.equal(writes, 1);
  }
});

test("test-package publication returns a callable registry check after a lost response", async t => {
  const run_id = "55555555-5555-4555-8555-555555555555";
  const archive = Buffer.from("archive");
  const digest = createHash("sha256").update(archive).digest("hex");
  const run = {id: run_id, commit: "a".repeat(40), runtime: "stdio", state: "artifact_ready", platform: "linux",
    artifact_sha256: digest, archive_format: "zip", artifact_name: "test.zip", entrypoint: "server"};
  const packageFields = {id: "saved-pkg", revision: 1, tool_key: "mcp-preview-" + run_id, version: "0.0.0-preview",
    git_commit_sha: run.commit, interpreter: "node", command_args: ["--stdio"]};
  for (const client of ["cursor", "opencode"] as const) {
    for (const mode of ["create_package", "upload_artifact"] as const) {
      const writes: string[] = [];
      let saved = mode === "upload_artifact";
      let uploaded = false;
      const session = await openServer({}, {
        apiJSON: async (method, path, _body, opts) => {
          if (path === "/api/mcp-source-builds/" + run_id) return run;
          const row = {...packageFields, artifacts: uploaded ? [{
            platform: run.platform, sha256: digest, archive_format: run.archive_format, entrypoint: run.entrypoint,
          }] : []};
          if (path.includes("tool-packages?")) return {items: saved ? [row] : []};
          if (method === "GET" && path.endsWith("/" + row.id)) return row;
          assert.equal(method, "POST");
          assert.equal(opts?.retryStaleSocket, false);
          writes.push("create");
          saved = true;
          throw new Error("connection closed");
        },
        apiBytes: async () => archive,
        apiForm: async (_method, _path, _fields, _file, opts) => {
          assert.equal(opts?.retryStaleSocket, false);
          writes.push("upload");
          uploaded = true;
          throw new Error("connection closed");
        },
        controlPlaneJSON: async () => {writes.push("dispatch"); throw new Error("unexpected dispatch");},
      }, client);
      t.after(session.close);
      const original = session.client.callTool(specialistCall(client, "yaaif_mcp", "source_install_test", "yaaif_mcp_source_install_test",
        {run_id, worker_id: "test-worker", interpreter: "node", command_args: ["--stdio"], confirm: true}));
      const result = await original;
      assert.equal(result.isError, true);
      const receipt = result.structuredContent!;
      assert.equal(receipt.failed_step, mode);
      assert.equal(receipt.run_id, run_id);
      assert.equal(receipt.outcome, "unknown");
      assert.equal(receipt.package_id, uploaded ? packageFields.id : undefined);
      const [status] = receipt.next_calls as ToolCall[];
      const input = client === "opencode" ? status.arguments.arguments : status.arguments;
      assert.equal(input.expected_sha256, digest);
      assert.equal(input.expected_package_id, uploaded ? packageFields.id : undefined);
      const recovered = await session.client.callTool(status);
      assert.notEqual(recovered.isError, true);
      assert.equal(recovered.structuredContent?.state, uploaded ? "matching" : "awaiting_upload");
      assert.equal(recovered.structuredContent?.observed?.package_id, packageFields.id);
      assert.equal(recovered.structuredContent?.observed?.sha256, uploaded ? digest : null);
      if (uploaded) {
        packageFields.id = "replacement";
        assert.equal((await session.client.callTool(status)).structuredContent?.state, "replaced");
        packageFields.id = "saved-pkg";
      }
      run.artifact_sha256 = "b".repeat(64);
      assert.equal((await session.client.callTool(status)).structuredContent?.state, "build_changed");
      run.artifact_sha256 = digest;
      assert.deepEqual(writes, [uploaded ? "upload" : "create"]);
    }
  }
});

test("a context switch between deployment registration and Scenario binding preserves the scoped receipt", async t => {
  const deployment = {id: "dep", external_mcp_server_id: "srv", resource: {generation: 3},
    status: {observed_generation: 3, conditions: [{type: "Registered", status: "True", observed_generation: 3}]}};
  for (const client of ["opencode", "cursor"] as const) {
    let selected = "tenant";
    let registrations = 0;
    let bindings = 0;
    let operation: string | undefined;
    const session = await openServer({}, {
      apiJSON: async (method, _path, body, opts) => {
        assert.equal(opts?.expectedContext?.tenant, selected);
        if (method === "POST") {
          operation = (body as {operation_id: string}).operation_id;
          registrations++;
          selected = "switched";
        }
        return {...deployment, resource: {...deployment.resource, registration_operation_id: operation},
          status: {...deployment.status, registered_operation_id: operation}};
      },
      agentJSON: async (_method, _path, _body, opts) => {
        if (opts?.expectedContext?.tenant !== selected) throw new ApiContextChangedError();
        bindings++;
        return {bound: true};
      },
    }, client);
    t.after(session.close);
    const registered = await session.client.callTool(specialistCall(client, "yaaif_deployments", "register", "yaaif_mcp_deployment_register",
      {deployment_id: "dep", spec_id: "spec", slot_key: "mcp", spec_version: 1}));
    assert.equal(registered.isError, true);
    const receipt = registered.structuredContent!;
    assert.equal(receipt.completed_step, "register");
    assert.equal(receipt.expected_scope.tenant, "tenant");
    const retry = receipt.retry_binding as ToolCall;
    const args = client === "opencode" ? retry.arguments.arguments : retry.arguments;
    args.spec_version = 2;
    selected = "tenant";
    assert.notEqual((await session.client.callTool(retry)).isError, true);
    assert.equal(registrations, 1);
    assert.equal(bindings, 1);
  }
});

test("test install status confirms only the operation's reviewed archive completed on the worker", async t => {
  const run_id = "55555555-5555-4555-8555-555555555555";
  const sha256 = "a".repeat(64);
  const base = {dispatch_type: "tool_install", operation_id: run_id, package_id: "pkg", version: "0.0.0-preview",
    sha256, tool_key: "mcp-preview-" + run_id, download_url: "signed-fixture"};
  let payload = base;
  let result = {version: base.version};
  let status = "completed";
  let missing = false;
  const session = await openServer({}, {controlPlaneJSON: async (method, path) => {
    assert.equal(method, "GET");
    assert.equal(path, "/api/desktop/runs/job?progress_view=summary");
    if (missing) throw new ApiHttpError("run detail unavailable", 404);
    return {id: "job", status, payload, result, worker_id: "worker"};
  }});
  t.after(session.close);
  const check = () => session.client.callTool(specialistCall("opencode", "yaaif_mcp", "source_test_install_status", "",
    {run_id, worker_id: "worker", expected_package_id: "pkg", expected_sha256: sha256, expected_worker_run_id: "job"}));
  const matched = await check();
  assert.equal(matched.structuredContent?.state, "confirmed");
  assert.ok(!JSON.stringify(matched).includes("signed-fixture"));
  status = "queued";
  assert.equal((await check()).structuredContent?.state, "pending");
  status = "canceled";
  assert.equal((await check()).structuredContent?.state, "canceled");
  status = "completed";
  payload = {...base, package_id: "replacement"};
  assert.equal((await check()).structuredContent?.state, "mismatch");
  payload = {...base, sha256: "b".repeat(64)};
  assert.equal((await check()).structuredContent?.state, "mismatch");
  payload = {...base, sha256: undefined};
  assert.equal((await check()).structuredContent?.state, "unverified");
  payload = base;
  result = {skipped: true};
  assert.equal((await check()).structuredContent?.state, "skipped");
  missing = true;
  assert.equal((await check()).structuredContent?.state, "not_found");
});

test("deployment follow-ups carry the original tenant through rollout and diagnostic reads", async t => {
  const writes = [];
  const reads = [];
  let selected = "tenant";
  const session = await openServer({}, {
    apiJSON: async (method, path, _body, opts) => {
      assert.equal(opts?.expectedContext?.tenant, selected);
      if (method === "POST") writes.push(path);
      else reads.push(path);
      return path.includes("/events") ? {items: []} : {id: "dep", definition_revision: "2026-12-21T10:21:42Z"};
    },
    apiText: async (path, _limit, opts) => {
      assert.equal(opts?.expectedContext?.tenant, selected);
      reads.push(path);
      return {text: "ready", truncated: false};
    },
  });
  t.after(session.close);
  const created = await session.client.callTool(specialistCall("opencode", "yaaif_deployments", "create", "",
    {name: "App", image: "fixture"}));
  const calls = created.structuredContent?.next_calls as ToolCall[];
  for (const followup of calls) {
    assert.equal(followup.arguments.arguments.expected_scope.tenant, "tenant");
    assert.notEqual((await session.client.callTool(followup)).isError, true);
    const wrong = structuredClone(followup);
    wrong.arguments.arguments.expected_scope.tenant = "different";
    assert.equal((await session.client.callTool(wrong)).isError, true);
  }
  assert.deepEqual(writes, ["/api/mcp-deployments", "/api/mcp-deployments/dep/deploy"]);
  assert.deepEqual(reads, ["/api/mcp-deployments/dep", "/api/mcp-deployments/dep", "/api/mcp-deployments/dep/pods", "/api/mcp-deployments/dep/events?limit=20", "/api/mcp-deployments/dep/logs"]);
});

test("a lost initial deploy is confirmed only by its own recorded and observed generation", async t => {
  const deployment = {id: "dep", desired_state: "running", phase: "running", resource: {generation: 2, exists: true},
    status: {observed_generation: 2, replicas: 1, ready_replicas: 1}};
  let operation: string;
  let recorded: {operation_id: string; action: string; generation: number; state: string} | undefined;
  let writes = 0;
  const session = await openServer({}, {apiJSON: async (method, path, body, opts) => {
    assert.equal(opts?.expectedContext?.tenant, "tenant");
    if (method === "POST") {
      assert.equal(opts?.retryStaleSocket, false);
      assert.equal(path, "/api/mcp-deployments/dep/deploy");
      operation = (body as {operation_id: string}).operation_id;
      writes++;
      throw new Error("response lost");
    }
    assert.equal(path, "/api/mcp-deployments/dep?operation_id=" + operation);
    return {...deployment, operation_attempt: recorded};
  }});
  t.after(session.close);
  const result = await session.client.callTool(specialistCall("opencode", "yaaif_deployments", "deploy", "", {deployment_id: "dep"}));
  assert.equal(result.structuredContent?.outcome, "unknown");
  const [check] = result.structuredContent!.next_calls as ToolCall[];
  assert.deepEqual(check.arguments.arguments.attempt, {action: "deploy", operation_id: operation!});
  const state = async () => (await session.client.callTool(check)).structuredContent?.deploy_state;
  assert.equal(await state(), "unconfirmed");
  deployment.resource.generation = 3;
  assert.equal(await state(), "unconfirmed");
  deployment.status.observed_generation = 3;
  assert.equal(await state(), "unconfirmed");
  recorded = {operation_id: operation!, action: "deploy", generation: 3, state: "current"};
  assert.equal(await state(), "confirmed");
  recorded.state = "superseded";
  assert.equal(await state(), "superseded");
  assert.equal(writes, 1);
});

test("Access invitations send an explicitly confirmed Keycloak email without returning credentials", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    let writes = 0;
    let loseResponse = false;
    const operations = new Map();
    const session = await openServer({}, {apiJSON: async (method, path, body, opts) => {
      assert.equal(opts?.expectedContext?.tenant, "tenant");
      const user = {id: "u1", email: "reader@example.test", role: "VIEWER", active: true, temporary_password: "must-not-echo"};
      const base = "/api/users/invite/operations";
      if (method === "GET") {
        assert.ok(path.startsWith(base + "/"));
        return operations.get(path.slice(base.length + 1));
      }
      writes++;
      assert.equal(path, base);
      assert.equal(opts?.retryStaleSocket, false);
      const {operation_id, resend_of, confirm_resend} = body as {operation_id: string; resend_of?: string; confirm_resend?: boolean};
      assert.deepEqual(body, {basics: {email: user.email, display_name: "Reader", send_invitation_message: true},
        assignments: {platform_role: "VIEWER", active: true}, operation_id, resend_of, confirm_resend});
      const operation = {operation_id, tenant_id: "tenant", platform_user_id: user.id, email: user.email, active: true,
        role: user.role, invitation_id: "inv-1", state: loseResponse ? "email_unknown" : "email_accepted", resend_of, value: "must-not-echo"};
      operations.set(operation_id, operation);
      if (loseResponse) throw new Error("must-not-echo");
      return {user, operation, invitation: {id: "inv-1", tenant_id: "tenant", platform_user_id: "u1", email: user.email, status: "pending", link: "must-not-echo"}};
    }}, client);
    t.after(session.close);
    const invite = (extra = {}) => session.client.callTool(specialistCall(client, "yaaif_access", "invite", "yaaif_user_invite",
      {email: " Reader@Example.test ", display_name: "Reader", ...extra}));
    assert.equal((await invite()).isError, true);
    assert.equal((await invite({confirm: true, role: "ADMIN"})).isError, true);
    assert.equal(writes, 0);
    const preview = async () => (await session.client.callTool(specialistCall(client, "yaaif_access", "invite_preview",
      "yaaif_user_invite_preview", {}))).structuredContent!;
    const sent = await invite({confirm: true, ...await preview()});
    assert.equal(sent.structuredContent?.invitation_id, "inv-1");
    assert.doesNotMatch(JSON.stringify(sent), /must-not-echo/);
    loseResponse = true;
    const prepared = await preview();
    const unknown = await invite({confirm: true, ...prepared});
    assert.equal(unknown.structuredContent?.outcome, "unknown");
    assert.equal(unknown.structuredContent?.operation_id, prepared.operation_id);
    assert.doesNotMatch(JSON.stringify(unknown), /must-not-echo/);
    const [lookup] = unknown.structuredContent!.next_calls as ToolCall[];
    const checked = await session.client.callTool(lookup);
    assert.equal(checked.structuredContent?.state, "email_unknown");
    assert.doesNotMatch(JSON.stringify(checked), /must-not-echo/);
    const retry = {...await preview(), confirm: true, resend_of: prepared.operation_id};
    assert.equal((await invite(retry)).isError, true);
    assert.equal(writes, 2);
    loseResponse = false;
    assert.equal((await invite({...retry, confirm_resend: true})).structuredContent?.state, "email_accepted");
    assert.equal(writes, 3);
  }
});

test("a restarted OpenCode plan retains scoped recovery calls and rejects unsafe receipt content", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-plan-recovery-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const endpoints = {apiBaseUrl: "https://original.test", agentBaseUrl: "https://original.test/agent"};
  const start = () => openServer({}, {apiJSON: async (method, path, _body, opts) => {
    assert.equal(method, "GET");
    assert.equal(path, "/api/users/u1");
    assert.equal(opts?.expectedContext?.tenant, "tenant");
    return {id: "u1", email: "reader@example.test", role: "VIEWER"};
  }}, "opencode", endpoints, new PlanExecutionStore(home));
  const first = await start();
  t.after(first.close);
  const plan = (session, action, args = {}) => session.client.callTool({name: "yaaif_plans",
    arguments: {action: "execution_" + action, arguments: {slug: "recovery", ...args}}});
  assert.notEqual((await plan(first, "save", {steps: [{id: "write", tool: "yaaif_access"}]})).isError, true);
  const read = specialistCall("opencode", "yaaif_access", "get", "", {user_id: "u1"});
  const wrongScope = specialistCall("opencode", "yaaif_access", "get", "", {
    user_id: "u1", expected_scope: {profile: "default", tenant: "other", origin: endpoints.apiBaseUrl + "|" + endpoints.agentBaseUrl},
  });
  const mutation = specialistCall("opencode", "yaaif_access", "invite", "", {email: "reader@example.test", confirm: true});
  const unsafeRecovery = [
    {recovery_calls: [wrongScope]}, {recovery_calls: [mutation]}, {recovery_ids: {credential_id: "ymp-testcredentialvalue"}},
    {recovery_calls: [specialistCall("opencode", "yaaif_access", "get", "", {user_id: "ymp-testcredentialvalue"})]},
  ];
  for (const unsafe of unsafeRecovery) {
    const rejected = await plan(first, "claim_step", {step_id: "write", expected_step_revision: 0, ...unsafe});
    assert.equal(rejected.isError, true);
    assert.doesNotMatch(JSON.stringify(rejected), /ymp-testcredentialvalue/);
  }
  const claim = await plan(first, "claim_step", {step_id: "write", expected_step_revision: 0,
    recovery_calls: [read], recovery_ids: {user_id: "u1"}});
  const restored = await start();
  t.after(restored.close);
  const [claimed] = (await plan(restored, "resume")).structuredContent?.resume.in_flight;
  assert.equal(claimed.recovery_ids.user_id, "u1");
  assert.equal((await restored.client.callTool(claimed.recovery_calls[0])).structuredContent?.user?.id, "u1");
  const update = {...claim.structuredContent, status: "reconciliation_required", error: "Write response lost"};
  for (const unsafe of [...unsafeRecovery, {recovery_ids: {user_id: "a-different-user"}}]) {
    const rejected = await plan(first, "update_step", {...update, ...unsafe});
    assert.equal(rejected.isError, true);
    assert.doesNotMatch(JSON.stringify(rejected), /ymp-testcredentialvalue/);
  }
  const packageRead = specialistCall("opencode", "yaaif_mcp", "source_test_package_status", "",
    {run_id: "d79f56ff-1396-47ea-8716-745d0fd60d15"});
  const saved = await plan(first, "update_step", {...update, recovery_calls: [read, packageRead]});
  assert.notEqual(saved.isError, true);
  const restarted = await start();
  t.after(restarted.close);
  const resumed = await plan(restarted, "resume");
  const [step] = resumed.structuredContent?.resume.reconciliation_required;
  assert.equal(step.recovery_ids.user_id, "u1");
  assert.deepEqual(step.recovery_calls[0].arguments.arguments.expected_scope,
    {profile: "default", tenant: "tenant", origin: endpoints.apiBaseUrl + "|" + endpoints.agentBaseUrl});
  assert.deepEqual(step.recovery_calls[1].arguments.arguments.expected_scope, step.recovery_calls[0].arguments.arguments.expected_scope);
  const found = await restarted.client.callTool(step.recovery_calls[0]);
  assert.equal(found.structuredContent?.user?.id, "u1");
  const completed = await plan(restarted, "update_step", {step_id: step.step_id, expected_step_revision: step.expected_step_revision,
    status: "done", reconciliation_note: "Verified the account through the persisted lookup."});
  assert.equal(completed.structuredContent?.execution.steps[0].recovery_calls, undefined);
});

test("OpenCode plan claim returns one scoped dispatch with the same operation ID as recovery", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-plan-dispatch-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  let writes = 0;
  let sent: unknown;
  const session = await openServer({}, {apiJSON: async (method, _path, body, opts) => {
    assert.equal(method, "POST");
    assert.equal(opts?.expectedContext?.tenant, "tenant");
    sent = (body as {operation_id: string}).operation_id;
    writes++;
    return {id: "dep"};
  }}, "opencode", {apiBaseUrl: "https://original.test", agentBaseUrl: "https://original.test/agent"}, new PlanExecutionStore(home));
  t.after(session.close);
  const plan = (action: string, args = {}) => session.client.callTool({name: "yaaif_plans",
    arguments: {action: "execution_" + action, arguments: {slug: "dispatch", ...args}}});
  const operation_id = "3e5d1771-0082-484d-a730-6245946bd55d";
  const steps = [{id: "initial", tool: "YAA_F_yaaif_deployments", arguments: {action: "deploy", arguments: {deployment_id: "dep", operation_id}}}];
  assert.notEqual((await plan("save", {steps})).isError, true);
  const step = {step_id: "initial", expected_step_revision: 0};
  assert.equal((await plan("claim_step", {...step, recovery_ids: {operation_id:"7a80004e-c0ac-444a-b188-a4620b417df2"}})).isError, true);
  const claim = await plan("claim_step", step);
  const receipt = claim.structuredContent!;
  const dispatch = receipt.dispatch_call as ToolCall;
  assert.equal(dispatch.name, "yaaif_deployments");
  assert.deepEqual(dispatch.arguments, {action: "deploy", arguments:{deployment_id:"dep", operation_id, expected_scope:receipt.expected_scope}});
  assert.equal(receipt.recovery_ids?.operation_id, operation_id);
  assert.equal(receipt.recovery_calls?.[0].arguments.arguments.attempt.operation_id, operation_id);
  assert.equal(writes, 0);
  const executed = await session.client.callTool(dispatch);
  assert.equal(executed.structuredContent?.operation_id, operation_id);
  assert.equal(sent, operation_id);
  assert.equal(writes, 1);
});

test("a lost deployment draft response exposes its scoped creation receipt", async t => {
  for (const client of ["opencode", "cursor"] as const) {
    const operation_id = "c1d212a2-c443-43ab-bb30-bbef33ecff64";
    const seen: string[] = [];
    let draft_state = "draft";
    const session = await openServer({}, {apiJSON: async (method, path, body, options) => {
      seen.push(method + " " + path);
      if (method === "POST") {
        assert.equal(options?.retryStaleSocket, false);
        assert.equal((body as Record<string, unknown>).operation_id, operation_id);
        throw new Error("draft response lost");
      }
      assert.equal(path, "/api/mcp-deployments/creation-operations/" + operation_id);
      return {operation_id, deployment_id: "reviewed-draft", draft_state, definition_revision: "2026-12-21T10:21:42.123456Z"};
    }}, client);
    t.after(session.close);
    const result = await session.client.callTool(specialistCall(client, "yaaif_deployments", "create", "yaaif_mcp_deployment_create",
      {name: "demo", image: "example.com/demo:1", operation_id}));
    assert.equal(result.structuredContent?.outcome, "unknown");
    const check = (result.structuredContent?.next_calls as ToolCall[])[0];
    const restored = await session.client.callTool(check);
    assert.equal(restored.structuredContent?.deployment_id, "reviewed-draft");
    const deploy = restored.structuredContent?.deploy_call as ToolCall;
    const deployArgs = client === "opencode" ? deploy.arguments.arguments as Record<string, unknown> : deploy.arguments;
    assert.equal(deployArgs.expected_definition_revision, "2026-12-21T10:21:42.123456Z");
    draft_state = "changed";
    const changed = await session.client.callTool(check);
    assert.equal(changed.structuredContent?.draft_state, "changed");
    assert.equal(changed.structuredContent?.deploy_call, undefined);
    assert.equal(seen.filter(call => call.startsWith("POST")).length, 1);
  }
});

test("a plan claim saves receipt calls before dispatch and checks the active tool list", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-claim-recovery-"));
  const session = await openServer({}, {}, "opencode", {apiBaseUrl: "https://fixture.test", agentBaseUrl: "https://fixture.test/agent-service"}, new PlanExecutionStore(home));
  t.after(async () => {
    await session.close();
    await rm(home, {recursive: true, force: true});
  });
  const plan = (action: string, args: Record<string, unknown>) => session.client.callTool({
    name: "yaaif_plans", arguments: {action, arguments: args},
  });
  const review = {source: "0".repeat(64), destination: "1".repeat(64), draft: "2".repeat(64)};
  const profiles = {source_profile_id: "source", destination_profile_id: "destination"};
  const steps = [
    {router: "yaaif_migration", action: "scenario_copy", check: "scenario_copy",
      args: {...profiles, spec_id: "source-id", revision: 1, expected_review: review, destination_slug: "reviewed", dry_run: false, confirm: true}},
    {router: "yaaif_migration", action: "skill_copy", check: "skill_copy",
      args: {...profiles, skill_id: "skill-id", expected_review: review, dry_run: false, confirm: true}},
    {router: "yaaif_access", action: "invite", check: "invite_status", args: {email: "user@example.com", confirm: true}},
    {router: "yaaif_deployments", action: "create", check: "create_status", args: {name: "draft", image: "example.com/demo:1"}},
  ];
  for (const {router, action, check, args} of steps) {
    const saved = await plan("execution_save", {slug: action, steps: [{id: "step", tool: router, arguments: {action, arguments: args}}]});
    assert.notEqual(saved.isError, true, JSON.stringify(saved.content));
    const revision = saved.structuredContent?.resume?.next_step?.expected_step_revision ?? saved.structuredContent?.execution?.revision;
    const claim = {slug: action, step_id: "step", expected_step_revision: revision};
    const denied = await plan("execution_claim_step", {...claim, available_tools: ["YAA_F_yaaif_plans"]});
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /Required tools/);
    const accepted = await plan("execution_claim_step", {...claim, available_tools: [`YAA_F_${router}`]});
    assert.notEqual(accepted.isError, true, JSON.stringify(accepted.content));
    const status = accepted.structuredContent?.recovery_calls?.[0];
    assert.equal(status.name, router);
    assert.equal(status.arguments.action, check);
    const id = accepted.structuredContent?.recovery_ids?.creation_operation_id ?? accepted.structuredContent?.recovery_ids?.operation_id;
    assert.equal(status.arguments.arguments.recover_creation_id ?? status.arguments.arguments.operation_id, id);
    const resumed = await plan("execution_resume", {slug: action});
    assert.deepEqual(resumed.structuredContent?.resume?.in_flight?.[0]?.recovery_calls, [status]);
  }
});

test("invalid executable steps cannot be claimed and manual steps remain available", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-invalid-plan-step-"));
  const store = new PlanExecutionStore(home);
  const endpoints = {apiBaseUrl: "https://fixture.test", agentBaseUrl: "https://fixture.test/agent-service"};
  const scope = {profile_id: "default", tenant_id: "tenant", platform_origin: endpoints.apiBaseUrl + "|" + endpoints.agentBaseUrl};
  const session = await openServer({}, {}, "opencode", endpoints, store);
  t.after(async () => { await session.close(); await rm(home, {recursive: true, force: true}); });
  const plan = (action: string, args: Record<string, unknown>) => session.client.callTool({
    name: "yaaif_plans", arguments: {action, arguments: args},
  });
  const bad = {id: "bad", tool: "yaaif_deployments", kind: "tool" as const, arguments: {action: "deploy", arguments: {}}};
  assert.notEqual((await plan("execution_save", {slug: "bad", steps: [bad]})).isError, true);
  const before = await store.get("bad", scope);
  const rejected = await plan("execution_claim_step", {slug: "bad", step_id: "bad", expected_step_revision: 0});
  assert.equal(rejected.isError, true);
  assert.match(JSON.stringify(rejected.content), /Invalid executable step bad/);
  assert.deepEqual(await store.get("bad", scope), before);
  const manual = {id: "manual", tool: "Review with the team", kind: "manual"};
  assert.notEqual((await plan("execution_save", {slug: "manual", steps: [manual]})).isError, true);
  const claim = await plan("execution_claim_step", {slug: "manual", step_id: "manual", expected_step_revision: 0});
  assert.notEqual(claim.isError, true);
  assert.equal(claim.structuredContent?.dispatch_call, undefined);
});

test("reopening a plan uses the scoped live receipt and keeps the original operation ID", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-plan-reopen-"));
  let state = "current";
  const session = await openServer({}, {apiJSON: async (method, path, _body, opts) => {
    assert.equal(method, "GET");
    assert.equal(opts?.expectedContext?.tenant, "tenant");
    const id = path.split("operation_id=")[1];
    assert.ok(id);
    return {id: "dep", operation_attempt: {operation_id: id, action: "deploy", state}, phase: "pending"};
  }}, "opencode", {apiBaseUrl: "https://fixture.test", agentBaseUrl: "https://fixture.test/agent-service"}, new PlanExecutionStore(home));
  t.after(async () => { await session.close(); await rm(home, {recursive: true, force: true}); });
  const plan = (action: string, args: Record<string, unknown>) => session.client.callTool({
    name: "yaaif_plans", arguments: {action, arguments: {slug: "deploy", ...args}},
  });
  const step = {id: "deploy", tool: "yaaif_deployments", arguments: {action: "deploy", arguments: {deployment_id: "dep"}}};
  assert.notEqual((await plan("execution_save", {steps: [step]})).isError, true);
  const first = await plan("execution_claim_step", {step_id: step.id, expected_step_revision: 0});
  assert.notEqual(first.isError, true, JSON.stringify(first.content));
  const original = first.structuredContent!.recovery_ids.operation_id;
  const failed = await plan("execution_update_step", {step_id: step.id, status: "failed",
    expected_step_revision: first.structuredContent!.expected_step_revision, claim_token: first.structuredContent!.claim_token});
  const held = failed.structuredContent!.resume.reconciliation_required[0];
  const update = {step_id: step.id, expected_step_revision: held.expected_step_revision, reconciliation_note: "Read the original operation."};
  assert.equal((await plan("execution_update_step", {...update, status: "done"})).isError, true);
  assert.equal((await plan("execution_update_step", {...update, status: "pending"})).isError, true);
  state = "accepted";
  const reopened = await plan("execution_update_step", {...update, status: "pending"});
  assert.notEqual(reopened.isError, true, JSON.stringify(reopened.content));
  const claim = {step_id: step.id, expected_step_revision: reopened.structuredContent!.resume.next_step.expected_step_revision};
  assert.equal((await plan("execution_claim_step", {...claim, recovery_ids: {operation_id: "c1d212a2-c443-43ab-bb30-bbef33ecff64"}})).isError, true);
  const resumed = await plan("execution_claim_step", claim);
  assert.equal(resumed.structuredContent?.recovery_ids.operation_id, original);
  assert.equal(resumed.structuredContent?.dispatch_call.arguments.arguments.operation_id, original);
});

test("a reviewed rollout never falls back to an unguarded write", async t => {
  const revision = "2026-12-21T10:21:42.123Z";
  const scope = {profile: "default", tenant: "tenant", origin: "undefined|undefined"};
  let supportsReview = false;
  let writes = 0;
  const session = await openServer({}, {apiJSON: async (method, _path, body) => {
    if (method === "GET") return {id: "dep", ...(supportsReview && {definition_revision: revision})};
    writes++;
    assert.equal((body as Record<string, unknown>).expected_definition_revision, revision);
    throw new ApiHttpError("the reviewed deployment definition changed", 409, {error_code: "deployment_definition_changed"});
  }});
  t.after(session.close);
  const args = {deployment_id: "dep", expected_definition_revision: revision, expected_scope: scope};
  const deploy = specialistCall("opencode", "yaaif_deployments", "deploy", "", args);
  const unsupported = await session.client.callTool(deploy);
  assert.equal(unsupported.isError, true);
  assert.equal(writes, 0);
  supportsReview = true;
  const stale = await session.client.callTool(deploy);
  assert.equal(stale.structuredContent?.code, "deployment_definition_changed");
  assert.equal(stale.structuredContent?.next_calls?.[0]?.arguments.action, "status");
  assert.equal(writes, 1);
});

test("source publish rejects a switched tenant and reconciles the reviewed branch after a lost response", async t => {
  const source = "00000000-0000-4000-8000-000000000001";
  const change = "00000000-0000-4000-8000-000000000002";
  const commit = "b".repeat(40);
  const branch = `yaaif/${source}/${change}`;
  let tenant = "tenant";
  let writes = 0;
  const session = await openServer(undefined, {apiJSON: async (method, path, _body, opts) => {
    assert.equal(opts?.expectedContext?.tenant, "tenant");
    if (method === "POST") {
      assert.equal(path, `/api/mcp-sources/${source}/push`);
      assert.equal(opts?.retryStaleSocket, false);
      writes++;
      throw new Error("lost response");
    }
    assert.equal(path, `/api/mcp-sources/${source}?change_id=${change}&view=review`);
    return {branch, head: commit, review: {state: "open", head_commit: commit}};
  }}, "opencode", {}, undefined, () => tenant);
  t.after(session.close);
  const publish = () => session.client.callTool({name: "yaaif_mcp", arguments: {action: "source_publish", arguments: {
    source_id: source, change_id: change, message: "Fixture", expected_head: "a".repeat(40),
    prepared_at: "2026-01-01T00:00:00Z", preview_hash: "c".repeat(64), confirm: true,
    expected_scope: fixtureSourceScope, expected_commit: commit, reviewed_branch: branch,
  }}});
  tenant = "wrong";
  assert.equal((await publish()).structuredContent?.outcome, "not_dispatched");
  assert.equal(writes, 0);
  tenant = "tenant";
  const lost = await publish();
  assert.equal(lost.structuredContent?.outcome, "unknown");
  const [next] = lost.structuredContent?.next_calls as ToolCall[];
  assert.equal((await session.client.callTool(next)).structuredContent?.publication_state, "confirmed");
  assert.equal(writes, 1);
});

test("the Plan router rejects execution actions and records no claimed progress", async t => {
  const session = await openServer();
  t.after(session.close);
  const call = (action: string, args: Record<string, unknown> = {}) =>
    session.client.callTool({name: "yaaif_planning", arguments: {action, arguments: args}});
  assert.notEqual((await call("help")).isError, true);
  assert.equal((await call("yaaif_plan_execution_claim_step")).isError, true);
  const result = await call("yaaif_plan_execution_save", {
    slug: "test", steps: [{id: "first", tool: "yaaif_whoami", status: "done"}],
  });
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), /pending steps only/);
});

test("lost source create and merge responses return scoped read-only calls", async t => {
  const source_id = "00000000-0000-4000-8000-000000000001";
  const change_id = "00000000-0000-4000-8000-000000000002";
  const commit = "a".repeat(40);
  const merge_commit = "b".repeat(40);
  const steps = [
    {path: "/api/mcp-sources", method: "POST"},
    {path: `/api/mcp-source-creation-operations/${promotionOperation}`, method: "GET",
      result: {operation_id: promotionOperation, state: "active", project: {id: source_id}}},
    {path: `/api/mcp-sources/${source_id}/merge`, method: "POST"},
    {path: `/api/mcp-sources/${source_id}/merge?change_id=${change_id}&commit=${commit}&review_number=17`, method: "GET",
      result: {number: 17, state: "merged", head_commit: commit, merge_commit}},
  ];
  const session = await openServer({}, {apiJSON: async (method, path, _body, opts) => {
    const step = steps.shift();
    assert.ok(step);
    assert.equal(path, step.path);
    assert.equal(method, step.method);
    if (method === "POST") {
      assert.equal(opts?.retryStaleSocket, false);
      throw new Error("response lost");
    }
    return step.result;
  }});
  t.after(session.close);
  const call = (action: string, args: Record<string, unknown>) =>
    session.client.callTool({name: "yaaif_mcp", arguments: {action, arguments: {...args, expected_scope: fixtureSourceScope}}});
  const created = await call("source_create", {operation_id: promotionOperation, name: "weather", runtime: "http"});
  assert.equal(created.structuredContent?.outcome, "unknown");
  const [lookupProject] = created.structuredContent!.next_calls as ToolCall[];
  assert.deepEqual((await session.client.callTool(lookupProject)).structuredContent?.result,
    {operation_id: promotionOperation, state: "active", project: {id: source_id}});
  const merged = await call("source_merge", {source_id, change_id, commit, review_number: 17, confirm: true});
  assert.equal(merged.structuredContent?.outcome, "unknown");
  const [lookupMerge] = merged.structuredContent!.next_calls as ToolCall[];
  const observed = (await session.client.callTool(lookupMerge)).structuredContent!;
  assert.equal(observed.merge_state, "confirmed");
  assert.equal((observed.result as {merge_commit: string}).merge_commit, merge_commit);
  assert.equal(steps.length, 0);
});

test("OpenCode source plan claims persist scoped receipts and reconcile the original dispatch", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-source-plan-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const endpoints = {apiBaseUrl: "https://fixture.test", agentBaseUrl: "https://fixture.test/agent"};
  const expected_scope = {profile: "default", tenant: "tenant", origin: `${endpoints.apiBaseUrl}|${endpoints.agentBaseUrl}`};
  const source_id = "00000000-0000-4000-8000-000000000001";
  const change_id = "00000000-0000-4000-8000-000000000002";
  const run_id = "00000000-0000-4000-8000-000000000003";
  const deployment_id = "00000000-0000-4000-8000-000000000004";
  const commit = "a".repeat(40);
  let ready = false;
  const store = new PlanExecutionStore(home);
  const api = {apiJSON: async (method: string, path: string) => {
    assert.equal(method, "GET");
    const {pathname, searchParams} = new URL(path, endpoints.apiBaseUrl);
    if (pathname.includes("creation-operations")) return {operation_id: promotionOperation, state: "active", project: {id: source_id}};
    if (pathname.endsWith("/merge")) return {number: 17, state: "merged", head_commit: commit, merge_commit: "b".repeat(40)};
    if (pathname.includes("mcp-source-builds")) return {id: run_id, source_id, commit, state: "ready", has_build_log: true,
      ...(searchParams.has("promotion_operation_id") && {promotion: {run_id, commit, deployment_id, operation_id: promotionOperation}})};
    assert.equal(pathname, `/api/mcp-deployments/${deployment_id}`);
    assert.equal(searchParams.get("operation_id"), promotionOperation);
    return {id: deployment_id, desired_state: "running", phase: ready ? "running" : "pending",
      managed_source_commit: commit, running_source_commit: ready ? commit : "",
      resource: {exists: true, generation: 1}, status: {observed_generation: 1, replicas: 1, ready_replicas: Number(ready)},
      operation_attempt: {operation_id: promotionOperation, action: "deploy", state: "current", generation: 1}};
  }};
  const session = await openServer({}, api, "opencode", endpoints, store);
  t.after(session.close);
  const plan = (slug: string, action: string, args: Record<string, unknown>) => session.client.callTool({name: "yaaif_plans",
    arguments: {action: `execution_${action}`, arguments: {slug, ...args}}});
  for (const [action, check, args] of [
    ["source_create", "source_create_status", {name: "weather", runtime: "http", operation_id: promotionOperation}],
    ["source_rebuild_test", "source_build_status", {source_id, run_id, commit, container_port: 8080, mcp_path: "/mcp"}],
    ["source_merge", "source_merge_status", {source_id, change_id, commit, review_number: 17, confirm: true}],
    ["source_deploy", "source_build_status", {run_id, operation_id: promotionOperation, expected_commit: commit,
      deployment_id, expected_definition_revision: promotionRevision, confirm: true}],
  ] as const) {
    const slug = action.replaceAll("_", "-");
    const id = "source-step";
    const step = {id, tool: "yaaif_mcp", arguments: {action, arguments: {...args, expected_scope}}};
    const saved = await plan(slug, "save", {steps: [step]});
    assert.notEqual(saved.isError, true, JSON.stringify(saved.content));
    const claim = await plan(slug, "claim_step", {step_id: id, expected_step_revision: 0});
    assert.notEqual(claim.isError, true, JSON.stringify(claim.content));
    const receipt = claim.structuredContent!;
    assert.deepEqual(receipt.dispatch_call.arguments, step.arguments);
    assert.equal(receipt.recovery_calls[0].arguments.action, check);
    assert.deepEqual(receipt.recovery_calls[0].arguments.arguments.expected_scope, expected_scope);

    const held = await plan(slug, "update_step", {step_id: id, expected_step_revision: receipt.expected_step_revision,
      claim_token: receipt.claim_token, status: "failed"});
    assert.notEqual(held.isError, true, JSON.stringify(held.content));
    const reopened = await openServer({}, api, "opencode", endpoints, new PlanExecutionStore(home));
    try {
      const update = () => reopened.client.callTool({name: "yaaif_plans", arguments: {action: "execution_update_step",
        arguments: {slug, step_id: id, status: "done", reconciliation_note: "Verified the original source operation.",
          expected_step_revision: held.structuredContent!.resume.reconciliation_required[0].expected_step_revision}}});
      if (action === "source_deploy") {
        assert.equal((await update()).isError, true, "a saved promotion alone cannot complete the step");
        ready = true;
      }
      const done = await update();
      assert.notEqual(done.isError, true, JSON.stringify(done.content));
    } finally {
      await reopened.close();
    }
  }
});
