import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clientDescriptor } from "../config.js";
import type { Ctx } from "./ctx.js";
import { OPENCODE_TOOL_ALLOWLIST } from "./opencodeAllowlist.js";
import { registerAllTools } from "./register.js";

async function openServer() {
  const calls: Array<{ method: string; path: string }> = [];
  const ctx = {
    cfg: { client: clientDescriptor("opencode") },
    api: {
      agentJSON: async (method: string, path: string) => {
        calls.push({ method, path });
        return { id: "agent-1", name: "Routed agent" };
      },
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
