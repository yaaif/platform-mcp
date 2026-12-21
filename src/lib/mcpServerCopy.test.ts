import assert from "node:assert/strict";
import test from "node:test";
import type { Runtime } from "../runtime.js";
import { copyMcpServer } from "./mcpServerCopy.js";

function runtime(profile: string, calls: Array<{ method: string; path: string; body?: unknown }>, conflict = false): Runtime {
  return {
    cfg: { activeProfileId: profile },
    api: {
      agentJSON: async (method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        if (path === "/api/mcp-tools/servers/s1") return {
          id: "s1", name: "ERP", endpoint: "https://erp.example/mcp", description: "ERP tools",
          transport_type: "STREAMABLE_HTTP", timeout_seconds: 45,
          header_mappings: [{ header_name: "X-Key", credential_id: "cred-1", credential_key: "token", value_prefix: "Bearer " }],
        };
        if (path === "/api/mcp-tools/servers/s1/credential-profiles") return { items: [{ profile_name: "production" }] };
        if (path.startsWith("/api/mcp-tools/servers?q=")) return { items: conflict ? [{ server_name: "ERP", target: "https://erp.example/mcp" }] : [] };
        if (path === "/api/mcp-tools/servers/create-only" && method === "POST") return { id: "s2" };
        if (path === "/api/mcp-tools/servers/s2") return { ...calls.find(c => c.path.endsWith("/create-only"))?.body as object, id: "s2" };
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Runtime;
}

test("MCP server copy strips credential IDs and does not refresh tools", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const preview = await copyMcpServer({ source, destination, serverId: "s1", dryRun: true });
  assert.equal(preview.conflict, false);
  assert.deepEqual(preview.credential_profiles_required, ["production"]);
  assert.equal(calls.some((call) => call.method === "POST"), false);
  const copied = await copyMcpServer({ source, destination, serverId: "s1", expectedReview: preview.review, dryRun: false, confirm: true });
  assert.equal(copied.created.id, "s2");
  const create = calls.find((call) => call.method === "POST");
  assert.ok(create);
  assert.doesNotMatch(JSON.stringify(create.body), /cred-1/);
  assert.equal((create.body as {header_mappings?: unknown}).header_mappings, undefined);
  assert.deepEqual(copied.headers_to_rebind, [{ header_name: "X-Key", credential_key: "token", value_prefix: "Bearer " }]);
  assert.deepEqual(preview.headers_to_rebind, copied.headers_to_rebind);
  assert.doesNotMatch(JSON.stringify(copied), /cred-1/);
  assert.equal(calls.some((call) => call.path.endsWith("/refresh")), false);
  assert.equal(copied.created.refresh_required, true);
});

test("MCP server copy refuses destination conflicts", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  await assert.rejects(() => copyMcpServer({
    source: runtime("prod", calls),
    destination: runtime("stage", calls, true),
    serverId: "s1",
    dryRun: false,
    confirm: true,
  }), /already exists/);
  assert.equal(calls.some((call) => call.method === "POST"), false);
});

test("an unreadable source credential profile list stops preview and apply", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const source = runtime("prod", calls);
  const read = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (method, path, body, opts) => {
    if (path.endsWith("/credential-profiles")) throw new Error("profile list unavailable");
    return read(method, path, body, opts);
  };
  for (const dryRun of [true, false]) {
    await assert.rejects(copyMcpServer({source, destination: runtime("stage", calls), serverId: "s1", dryRun, confirm: true}),
      /profile list unavailable/);
  }
  assert.ok(calls.every(call => call.method === "GET"));
});

test("a registration race never supplies an existing server as a newly created destination", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  const writes: string[] = [];
  destination.api.agentJSON = async (method, path, body, opts) => {
    if (method === "POST") {
      writes.push(path);
      assert.equal(opts?.retryStaleSocket, false);
      throw new Error("destination MCP server already exists");
    }
    return request(method, path, body, opts);
  };
  const preview = await copyMcpServer({source: runtime("prod", calls), destination, serverId: "s1", dryRun: true});
  const created: unknown[] = [];
  await assert.rejects(copyMcpServer({source: runtime("prod", calls), destination, serverId: "s1",
    dryRun: false, confirm: true, expectedReview: preview.review, onCreated: id => created.push(id)}), /already exists/);
  assert.deepEqual(writes, ["/api/mcp-tools/servers/create-only"]);
  assert.deepEqual(created, []);
});

test("MCP server apply requires the reviewed connection, header requirements, and tenant", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const options = {source, destination, serverId: "s1", sourceTenantId: "one", destinationTenantId: "two"};
  const preview = await copyMcpServer({...options, dryRun: true});
  const apply = { ...options, dryRun: false, confirm: true };
  await assert.rejects(copyMcpServer(apply), /fresh copy preview/);
  const reviewed = {...apply, expectedReview: preview.review};
  await assert.rejects(copyMcpServer({...reviewed, newEndpoint: "https://different.example/mcp"}), /changed since review.*endpoint/);
  await assert.rejects(copyMcpServer({...reviewed, destinationTenantId: "other"}), /changed since review.*scope/);
  const read = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => {
    const result = await read(...args);
    return args[1].endsWith("/servers/s1") ? {...result, header_mappings: [], transport_type: "SSE", timeout_seconds: 90} : result;
  };
  await assert.rejects(copyMcpServer(reviewed), err => ["transport_type", "timeout_seconds", "headers_to_rebind"].every(field => err.message.includes(field)));
  assert.ok(calls.every(call => call.method === "GET"));
});

test("MCP readback reports differing fields without echoing credentials and rechecks the original ID", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  let altered = true;
  const read = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (...args) => {
    const result = await read(...args);
    if (!args[1].endsWith("/servers/s2")) return result;
    return altered ? {...result, id: "different", name: "different", endpoint: "https://changed.example/mcp",
      transport_type: "SSE", headers: {Authorization: "fixture-private-value"}} : {...result, oauth: {auth_type: "none"}};
  };
  const options = {source, destination, serverId: "s1"};
  const preview = await copyMcpServer({...options, dryRun: true});
  const apply = {...options, dryRun: false, confirm: true, expectedReview: preview.review};
  await assert.rejects(copyMcpServer(apply), err => {
    assert.equal(err.destinationId, "s2");
    assert.deepEqual(err.differingFields, ["id", "name", "endpoint", "transport_type", "headers"]);
    assert.doesNotMatch(String(err) + JSON.stringify(err), /fixture-private-value/);
    return true;
  });
  altered = false;
  const verified = await copyMcpServer({...apply, verifyDestinationId: "s2"});
  assert.equal(verified.created.id, "s2");
  assert.equal(calls.filter(call => call.method === "POST").length, 1);
});
