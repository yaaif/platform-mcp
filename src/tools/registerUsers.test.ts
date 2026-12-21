import assert from "node:assert/strict";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Ctx } from "./ctx.js";
import { ApiHttpError } from "../client/http.js";
import { registerUserTools } from "./registerUsers.js";

type RegisteredTool = {
  handler: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> }>;
};

test("yaaif_user_create posts to /api/users", async () => {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: RegisteredTool["handler"]) {
      tools.set(name, { handler });
    },
  } as unknown as McpServer;
  const ctx = {
    cfg: {}, auth: { accessToken: async () => ({session: {tenant_id: "t", subject: "s"}}) },
    api: {
      apiJSON: async (method: string, path: string, body?: unknown) => {
        if (method === "POST" && path === "/api/users") {
          assert.deepEqual(body, {
            name: "Ada Lovelace",
            email: "ada@example.com",
            role: "VIEWER",
            active: true,
          });
          return {
            id: "u1",
            name: "Ada Lovelace",
            email: "ada@example.com",
            role: "VIEWER",
            active: true,
            temporary_password: "TempPass!234",
            password_must_reset: true,
            identity_provider: "keycloak",
          };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Ctx;
  registerUserTools(server, ctx);

  const create = tools.get("yaaif_user_create");
  assert.ok(create);
  const result = await create.handler({ name: "Ada Lovelace", email: "ada@example.com" });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent?.user?.email, "ada@example.com");
  assert.doesNotMatch(JSON.stringify(result), /temporary_password|TempPass!234/);
  const reveal = await create.handler({name: "Ada Lovelace", email: "ada@example.com", reveal_temporary_password: true});
  assert.equal(reveal.structuredContent?.temporary_password, "TempPass!234");
  assert.equal(reveal.structuredContent?.user?.temporary_password, undefined);
  assert.equal(reveal.content[0].text.split("TempPass!234").length, 2);
});

test("yaaif_user_role_set requires confirm_admin_grant for ADMIN", async () => {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: RegisteredTool["handler"]) {
      tools.set(name, { handler });
    },
  } as unknown as McpServer;
  const calls: string[] = [];
  const ctx = {
    api: {
      apiJSON: async (method: string, path: string) => {
        calls.push(`${method} ${path}`);
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Ctx;
  registerUserTools(server, ctx);

  const roleSet = tools.get("yaaif_user_role_set");
  assert.ok(roleSet);
  const result = await roleSet.handler({ email: "ada@example.com", role: "ADMIN" });
  assert.equal(result.isError, true);
  assert.match(String(result.content?.[0]?.text ?? ""), /confirm_admin_grant/);
  assert.deepEqual(calls, []);
});

test("yaaif_user_role_set sends the reviewed identity and role", async () => {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: RegisteredTool["handler"]) {
      tools.set(name, { handler });
    },
  } as unknown as McpServer;
  const ctx = {
    cfg: {}, auth: { accessToken: async () => ({ session: { subject: "subject", tenant_id: "tenant" } }) },
    api: {
      apiJSON: async (method: string, path: string, body?: unknown) => {
        if (method === "GET" && path.startsWith("/api/users?")) {
          return { items: [{ id: "u1", email: "ada@example.com", role: "VIEWER", name: "Ada", active: true }] };
        }
        if (method === "GET" && path === "/api/users/u1") {
          return { id: "u1", email: "ada@example.com", role: "VIEWER", name: "Ada", active: true };
        }
        if (method === "PUT" && path === "/api/users/u1/role-reviewed") {
          assert.deepEqual(body, { role: "EDITOR", expected_role: "VIEWER", expected_email: "ada@example.com" });
          return { id: "u1", email: "ada@example.com", role: "EDITOR", name: "Ada", active: true };
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Ctx;
  registerUserTools(server, ctx);

  const roleSet = tools.get("yaaif_user_role_set");
  assert.ok(roleSet);
  const result = await roleSet.handler({ user_id: "u1", email: "ada@example.com", expected_role: "VIEWER", role: "editor" });
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent?.previous_role, "VIEWER");
});

test("role writes require a verified target across ID, email and paginated fallback", async () => {
  const tools = new Map<string, RegisteredTool>();
  const server = { registerTool(name, _schema, handler) { tools.set(name, { handler }); } } as unknown as McpServer;
  const user = { id: "u1", email: "ada@example.com", role: "VIEWER" };
  let writes = 0;
  let detail: unknown = user;
  let second: unknown = user;
  let stale = false;
  registerUserTools(server, { cfg: {client: {id: "cursor"}}, auth: { accessToken: async () => ({ session: { tenant_id: "t", subject: "s" } }) },
    api: { apiJSON: async (method, path, _body, opts) => {
      assert.equal(opts.expectedContext.tenant, "t");
      if (method === "PUT") {
        writes++;
        if (stale) throw new ApiHttpError("changed", 409, {code: "user_role_conflict"});
        return {...user, role: "EDITOR"};
      }
      if (path === "/api/users/u1") {
        if (detail instanceof Error) throw detail;
        return detail;
      }
      if (path.includes("offset=0")) return { items: [user], pagination: { has_more: true, next_offset: 1 } };
      return { items: [second], pagination: { has_more: false } };
    } },
  } as unknown as Ctx);
  const change = (selector: object) => tools.get("yaaif_user_role_set")!.handler({ role: "EDITOR", expected_role: "VIEWER", ...selector });
  const pair = { user_id: "u1", email: " Ada@Example.com " };
  for (detail of [new Error("timeout"), new ApiHttpError("denied", 403), new ApiHttpError("missing", 404),
    { ...user, id: "u2" }, { ...user, email: "other@example.com" }]) {
    assert.equal((await change(pair)).isError, true);
  }
  second = { ...user, id: "u2" };
  assert.equal((await change({ email: user.email })).isError, true);
  assert.equal(writes, 0);
  detail = user;
  assert.notEqual((await change(pair)).isError, true);
  detail = new ApiHttpError("unsupported", 405);
  assert.notEqual((await change(pair)).isError, true);
  assert.equal(writes, 2);
  detail = {...user, role: "ADMIN"};
  assert.equal((await change(pair)).structuredContent?.code, "user_role_conflict");
  assert.equal(writes, 2);
  detail = user;
  stale = true;
  const conflict = await change(pair);
  assert.equal(conflict.structuredContent?.code, "user_role_conflict");
  assert.deepEqual(conflict.structuredContent?.next_calls, [{name: "yaaif_user_get", arguments: {user_id: "u1", expected_scope: {profile: "default", tenant: "t", origin: "undefined|undefined"}}}]);
  assert.equal(writes, 3);
});

test("lost user writes return read-only lookup calls limited to the original platform and tenant", async () => {
  const tools = new Map<string, RegisteredTool>();
  const server = {registerTool(name, _schema, handler) { tools.set(name, {handler}); }} as unknown as McpServer;
  const cfg = {activeProfileId: "home", apiBaseUrl: "https://home.test", agentBaseUrl: "https://home.test/agent", client: {id: "cursor"}};
  let tenant = "team";
  let role = "VIEWER";
  let requests = [];
  const user = {id: "u1", email: "reader@example.test", temporary_password: "temporary-fixture"};
  registerUserTools(server, {
    cfg, auth: {accessToken: async () => ({session: {tenant_id: tenant, subject: "tester"}})},
    api: {apiJSON: async (method, path, body, opts) => {
      assert.equal(opts.expectedContext.tenant, "team");
      requests.push(method);
      if (method === "GET") return path.includes("?") ? {items: [{...user, role}]} : {...user, role};
      assert.equal(opts.retryStaleSocket, false);
      if (method === "PUT") role = body.role;
      throw new Error("response lost: temporary-fixture");
    }},
  } as unknown as Ctx);
  for (const [tool, args, observed] of [
    ["yaaif_user_create", {name: "Reader", email: user.email}, "VIEWER"],
    ["yaaif_user_role_set", {user_id: user.id, expected_role: "VIEWER", role: "EDITOR"}, "EDITOR"],
  ] as const) {
    const reply = await tools.get(tool)!.handler(args);
    assert.equal(reply.structuredContent?.outcome, "unknown");
    assert.doesNotMatch(JSON.stringify(reply), /temporary-fixture/);
    const [lookup] = reply.structuredContent?.next_calls;
    const check = tools.get(lookup.name)!.handler;
    const before = requests.length;
    tenant = "other";
    assert.equal((await check(lookup.arguments)).structuredContent?.code, "user_lookup_scope_changed");
    tenant = "team";
    cfg.apiBaseUrl = "https://repointed.test";
    assert.equal((await check(lookup.arguments)).structuredContent?.code, "user_lookup_scope_changed");
    cfg.apiBaseUrl = "https://home.test";
    assert.equal(requests.length, before);
    const found = await check(lookup.arguments);
    assert.equal(found.structuredContent?.user?.role, observed);
    assert.doesNotMatch(JSON.stringify(found), /temporary-fixture/);
    assert.deepEqual(requests.slice(before), ["GET"]);
  }
  assert.deepEqual(requests.filter(method => method !== "GET"), ["POST", "PUT"]);
});
