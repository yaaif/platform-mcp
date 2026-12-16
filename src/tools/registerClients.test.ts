import assert from "node:assert/strict";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { clientDescriptor } from "../config.js";
import type { Ctx } from "./ctx.js";
import { registerAllTools } from "./register.js";
import { OPENCODE_TOOL_ALLOWLIST } from "./opencodeAllowlist.js";

function registeredNames(client: "cursor" | "vscode" | "intellij" | "codex" | "claude" | "opencode"): string[] {
  const names: string[] = [];
  const server = {
    registerTool(name: string) {
      names.push(name);
    },
  } as unknown as McpServer;
  const ctx = { cfg: { client: clientDescriptor(client) } } as unknown as Ctx;
  registerAllTools(server, ctx);
  return names.sort();
}

test("editor descriptors share the full contract and OpenCode uses its compact contract", () => {
  const cursor = registeredNames("cursor");
  const vscode = registeredNames("vscode");
  const intellij = registeredNames("intellij");
  const codex = registeredNames("codex");
  const claude = registeredNames("claude");
  const opencode = registeredNames("opencode");

  assert.equal(new Set(cursor).size, cursor.length);
  assert.ok(cursor.length >= 179);
  assert.deepEqual(vscode, cursor);
  assert.deepEqual(intellij, cursor);
  assert.deepEqual(codex, cursor);
  assert.deepEqual(claude, cursor);
  assert.equal(cursor.includes("yaaif_mcp_source_pull"), false);
  assert.equal(cursor.includes("yaaif_mcp_source_push"), false);
  assert.deepEqual(opencode, [...OPENCODE_TOOL_ALLOWLIST].sort());
  assert.ok(opencode.length < 120);
  assert.equal(opencode.includes("yaaif_mcp_source_pull"), false);
  assert.equal(opencode.includes("yaaif_mcp"), true);
});
