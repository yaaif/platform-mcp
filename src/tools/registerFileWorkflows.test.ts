import assert from "node:assert/strict";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ApiHttpError, type ApiRequestOpts } from "../client/http.js";
import type { Ctx } from "./ctx.js";
import { OPENCODE_TOOL_ALLOWLIST_SET } from "./opencodeAllowlist.js";
import { registerFileWorkflowTools } from "./registerFileWorkflows.js";

type Handler = (args: Record<string, unknown>) => Promise<{ isError?: boolean; structuredContent?: Record<string, any> }>;

function setup(post: (path: string, body: Record<string, unknown>, method: string) => Promise<unknown>) {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _def: unknown, handler: Handler) {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  const calls: Array<{ method: string; path: string; body: Record<string, unknown> }> = [];
  const ctx = {
    cfg: { client: { id: "cursor" } },
    auth: { accessToken: async () => ({ session: { tenant_id: "t", subject: "s" } }) },
    api: {
      agentJSON: async (method: string, path: string, body: Record<string, unknown>, opts: ApiRequestOpts) => {
        assert.equal(opts.expectedContext?.tenant, "t");
        if (method === "PUT") {
          assert.equal(opts.retryStaleSocket, false);
          if (path.endsWith("?if_absent=true") && opts.headers) assert.equal(opts.headers["If-Match"], "*");
        }
        calls.push({ method, path, body });
        return post(path, body, method);
      },
    },
  } as unknown as Ctx;
  registerFileWorkflowTools(server, ctx);
  return { handlers, calls };
}

test("both tools are registered and exposed to OpenCode", () => {
  const { handlers } = setup(async () => ({}));
  assert.deepEqual([...handlers.keys()].sort(), ["yaaif_file_workflow_create", "yaaif_file_workflow_template"]);
  for (const name of handlers.keys()) assert.ok(OPENCODE_TOOL_ALLOWLIST_SET.has(name), `${name} missing from the OpenCode allowlist`);
});

test("template builds workflows and the event reference without calling the API", async () => {
  const { handlers, calls } = setup(async () => ({}));
  const result = await handlers.get("yaaif_file_workflow_template")!({ load_content: true, agent_id: "agent-9" });
  assert.ok(!result.isError);
  assert.equal(calls.length, 0);
  assert.equal(result.structuredContent!.workflows.length, 2);
  assert.ok(result.structuredContent!.payload_fields.includes("signal.payload.file_id"));
  assert.equal(result.structuredContent!.workflows[0].trigger_rules[0].filter_contains, "agent-9");
});

test("create posts one workflow per event under the ambient agent; dry_run posts nothing", async () => {
  const { handlers, calls } = setup(async (_path, body) => ({ id: `wf-${String(body.name).length}`, name: body.name }));
  const dry = await handlers.get("yaaif_file_workflow_create")!({ ambient_agent_id: "amb 1", dry_run: true });
  assert.equal(calls.length, 0);
  assert.equal(dry.structuredContent!.dry_run, true);

  const real = await handlers.get("yaaif_file_workflow_create")!({ ambient_agent_id: "amb 1", events: ["file.ready"] });
  assert.ok(!real.isError);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PUT");
  assert.equal(calls[0].path, `/api/ambient/agents/amb%201/workflow-creations/${real.structuredContent!.operation_id}.file.ready`);
  assert.equal((calls[0].body.trigger_rules as Array<Record<string, unknown>>)[0].source_type, "file");
  assert.equal(real.structuredContent!.created.length, 1);
});

test("create reports partial failures and bad input", async () => {
  let n = 0;
  const { handlers } = setup(async () => {
    if (++n === 2) throw new ApiHttpError("invalid workflow", 400);
    return { id: "wf" };
  });
  const partial = await handlers.get("yaaif_file_workflow_create")!({ ambient_agent_id: "a" });
  assert.equal(partial.isError, true);
  assert.equal(partial.structuredContent!.partial_success, true);
  assert.deepEqual(partial.structuredContent!.completed, [{ event: "file.ready", workflow_id: "wf" }]);
  assert.equal(partial.structuredContent!.failed[0].event, "file.failed");
  assert.equal(partial.structuredContent!.created.length, 1);
  assert.match(partial.structuredContent!.failed[0].error, /invalid workflow/);

  const none = await handlers.get("yaaif_file_workflow_create")!({ ambient_agent_id: "a", events: ["file.ready"], agent_id: "x", filter_contains: "y" });
  assert.ok(none.isError);
  assert.match(String(none.structuredContent!.error), /either agent_id or filter_contains/);
  assert.ok((await handlers.get("yaaif_file_workflow_create")!({ ambient_agent_id: " " })).isError);
});

test("ambiguous file creation checks the exact event before offering or performing a retry", async () => {
  const name = "File intake: ready";
  const row = { id: "wf", name, ambient_agent_id: "agent", trigger_rules: [{ source_type: "file", event_types: ["file.ready"] }] };
  let rows: unknown[] = [{ ...row, name: name + " later" }, { ...row, ambient_agent_id: "other" }];
  const { handlers, calls } = setup(async (path, _body, method) => {
    if (method === "PUT") {
      if (path.includes("?if_absent=true")) return { id: "wf", creation_replayed: true };
      throw new Error("response lost");
    }
    const query = new URL(path, "http://test").searchParams;
    assert.equal(query.get("ambient_agent_id"), "agent");
    assert.equal(query.get("q"), name);
    if (query.get("offset") === "0") return { items: [{ ...row, name: "other" }], pagination: { has_more: true, next_offset: 1 } };
    return { items: rows, pagination: { has_more: false } };
  });
  const create = handlers.get("yaaif_file_workflow_create")!;
  const first = await create({ ambient_agent_id: "agent", events: ["file.ready"] });
  assert.equal(first.isError, true);
  assert.equal(first.structuredContent!.partial_success, false);
  const failure = first.structuredContent!.failed[0];
  assert.equal(failure.lookup.state, "absent");
  assert.deepEqual(failure.retry_call.arguments.events, ["file.ready"]);
  for (const [state, items] of [
    ["present", [row]], ["name_conflict", [{ ...row, trigger_rules: [] }]], ["unknown", [{}]],
  ] as const) {
    rows = [...items];
    const checked = await create(failure.retry_call.arguments);
    if (state === "present") {
      assert.ok(!checked.isError);
      assert.deepEqual(checked.structuredContent!.replayed, [{ event: "file.ready", workflow_id: "wf" }]);
      continue;
    }
    const stopped = checked.structuredContent!.failed[0];
    assert.equal(checked.isError, true);
    assert.equal(stopped.lookup.state, state);
    assert.equal(stopped.retry_call, undefined);
    if (state !== "unknown") assert.deepEqual(stopped.lookup.ids, ["wf"]);
  }
  const writes = calls.filter(c => c.method === "PUT");
  assert.equal(writes.length, 2);
  assert.equal(writes[0].path + "?if_absent=true", writes[1].path);
  assert.equal(writes[0].path.split("/").pop(), failure.creation_id);
});

test("a retried batch addresses the same creation per event and keeps intentional batches independent", async () => {
  const ids = new Map<string, string>();
  const { handlers, calls } = setup(async (path, _body, method) => {
    assert.equal(method, "PUT");
    const previous = ids.get(path);
    if (previous) return { id: previous, creation_replayed: true };
    const id = "workflow-" + ids.size;
    ids.set(path, id);
    return { id };
  });
  const create = handlers.get("yaaif_file_workflow_create")!;
  const args = { ambient_agent_id: "a", operation_id: "22222222-2222-4222-8222-222222222222" };
  const first = await create(args);
  const again = await create(args);
  assert.ok(!first.isError && !again.isError);
  assert.deepEqual(again.structuredContent!.replayed, first.structuredContent!.completed);
  assert.deepEqual(again.structuredContent!.created, []);
  const separate = await create({ ambient_agent_id: "a" });
  assert.notEqual(separate.structuredContent!.operation_id, args.operation_id);
  assert.equal(ids.size, 4);
  assert.equal(calls.length, 6);
});
