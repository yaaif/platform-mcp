import assert from "node:assert/strict";
import test from "node:test";
import type { Runtime } from "../runtime.js";
import { copyAmbientWorkflow } from "./ambientCopy.js";

function runtime(profile: string, calls: Array<{ method: string; path: string; body?: unknown }>, conflict = false): Runtime {
  return {
    cfg: { activeProfileId: profile },
    api: {
      agentJSON: async (method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        if (path === "/api/ambient/workflows/wf-1") return {
          id: "wf-1", mode_override: "dry_run", mode: "dry_run", data_classification: "confidential",
          ambient_agent_id: "aa-1",
          name: "Nightly sync",
          description: "Sync records",
          enabled: true,
          workflow_async_enabled: true,
          requires_approval: true, requires_approval_override: true,
          workflow_graph: {
            nodes: [
              { id: "trigger", type: "trigger_workflow", config: { target_workflow_id: "wf-child" } },
              { id: "loop", type: "for_each", config: { child_workflow_id: "wf-child" } },
              { id: "safe", type: "tool_call", credential_id: "cred-1", approval_strategy_id: "approval-1", input: { url: "https://safe.example" } },
              { id: "secret", type: "action", token: "do-not-copy" },
            ],
          },
          policy: { allowed_child_workflow_ids: ["wf-child"], allowed_webhook_host_suffixes: [".example.com"] },
          trigger_rules: [{ event_type: "file.ready", agent_id: "chat-1", spec_id: "spec-1" }],
        };
        if (path === "/api/ambient/agents/aa-1") return { id: "aa-1", name: "Ambient" };
        if (path.startsWith("/api/ambient/agents?q=")) return { items: [{ id: "aa-stage", name: "Ambient" }] };
        if (path.startsWith("/api/ambient/workflows?ambient_agent_id=")) return { items: conflict ? [{ name: "Nightly sync" }] : [] };
        if (path.startsWith("/api/ambient/agents/aa-stage/workflow-creations/") && method === "PUT") return { id: "wf-stage" };
        if (path === "/api/ambient/workflows/stage-child") return {id: "stage-child"};
        if (path === "/api/ambient/workflows/wf-stage") return { ...(calls.find(call => call.method === "PUT")?.body as object), id: "wf-stage", workflow_async_override: false, mode_override: "dry_run", data_classification: "confidential", enabled: false, requires_approval: true, requires_approval_override: true };
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Runtime;
}

test("ambient copy sanitizes server IDs and creates a disabled workflow", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const preview = await copyAmbientWorkflow({ source, destination, workflowId: "wf-1", dryRun: true });
  assert.equal(preview.data_classification, "confidential");
  assert.equal(preview.conflict, false);
  assert.ok(preview.dependencies.includes("credential_id"));
  assert.ok(preview.dependencies.includes("approval_strategy_id"));
  assert.equal(calls.some((call) => call.method === "PUT"), false);
  assert.deepEqual(preview.child_workflow_bindings.map(b => b.path), [
    "workflow_graph.nodes[trigger].config.target_workflow_id", "workflow_graph.nodes[loop].config.child_workflow_id", "policy.allowed_child_workflow_ids[0]",
  ]);
  await assert.rejects(copyAmbientWorkflow({ source, destination, workflowId: "wf-1", dryRun: false, confirm: true }), /workflow_graph.nodes\[trigger\]/);
  assert.ok(calls.every(c => c.method === "GET"));
  const mapped = await copyAmbientWorkflow({source, destination, childWorkflowIds: {"wf-child": "stage-child"}, workflowId: "wf-1", dryRun: true});
  const copied = await copyAmbientWorkflow({ source, destination, expectedReview: mapped.review, childWorkflowIds: {"wf-child": "stage-child"}, workflowId: "wf-1", dryRun: false, confirm: true });
  assert.equal(copied.created.id, "wf-stage");
  const create = calls.find((call) => call.method === "PUT");
  const body = create?.body as { data_classification: string; enabled: boolean; workflow_async_enabled: boolean; requires_approval: boolean };
  assert.equal(body.data_classification, "confidential");
  assert.equal(body.enabled, false);
  assert.equal(body.workflow_async_enabled, false);
  assert.equal(body.requires_approval, true);
  assert.doesNotMatch(JSON.stringify(body), /cred-1|approval-1|do-not-copy|wf-child|chat-1|spec-1/);
  assert.match(JSON.stringify(body), /example.com/);
  assert.equal(JSON.stringify(body).match(/stage-child/g)?.length, 3);
});

test("ambient copy refuses conflicts", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  await assert.rejects(() => copyAmbientWorkflow({
    source: runtime("prod", calls),
    destination: runtime("stage", calls, true),
    workflowId: "wf-1",
    dryRun: false,
    confirm: true,
  }), /already exists/);
  assert.equal(calls.some((call) => call.method === "PUT"), false);
});

test("workflow copies distinguish inheritance from explicit approval on a different parent", async () => {
  for (const override of [null, true, false]) {
    const calls: Array<{method: string; path: string; body?: unknown}> = [];
    const source = runtime("prod", calls);
    const destination = runtime("stage", calls);
    const sourceRead = source.api.agentJSON.bind(source.api);
    source.api.agentJSON = async <T>(...args: Parameters<typeof sourceRead>): Promise<T> => ({
      ...await sourceRead<object>(...args), requires_approval: override ?? false, requires_approval_override: override,
    }) as T;
    const dest = destination.api.agentJSON.bind(destination.api);
    destination.api.agentJSON = async <T>(...args: Parameters<typeof dest>): Promise<T> => {
      if (args[1] === "/api/ambient/agents/aa-stage") return {id: "aa-stage", requires_approval: true} as T;
      if (args[1] === "/api/ambient/workflows/wf-stage") {
        return {...calls.find(c => c.method === "PUT")?.body as object, id: "wf-stage", workflow_async_override: false, mode_override: "dry_run", enabled: false, data_classification: "confidential",
          requires_approval: override ?? true, requires_approval_override: override} as T;
      }
      return dest<T>(...args);
    };
    const options = {source, destination, childWorkflowIds: {"wf-child": "stage-child"}, workflowId: "wf-1", ambientAgentId: "aa-stage"};
    const preview = await copyAmbientWorkflow({...options, dryRun: true});
    assert.equal(preview.requires_approval, override ?? true);
    assert.equal(preview.requires_approval_override, override);
    await copyAmbientWorkflow({...options, expectedReview: preview.review, dryRun: false, confirm: true});
    const body = calls.find(call => call.method === "PUT")!.body as Record<string, unknown>;
    assert.equal(body.enabled, false);
    assert.equal(Object.hasOwn(body, "requires_approval"), override !== null);
    assert.equal(body.requires_approval, override ?? undefined);
  }
});

test("a read-back with a different workflow classification cannot confirm a copy", async () => {
  const calls: Array<{ method: string; path: string }> = [];
  const destination = runtime("stage", calls);
  const original = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async <T>(...args: Parameters<typeof original>): Promise<T> =>
    args[1] === "/api/ambient/workflows/wf-stage" ? { id: "wf-stage", enabled: false, data_classification: "public" } as T : original<T>(...args);
  const options = {source: runtime("prod", calls), destination, childWorkflowIds: {"wf-child": "stage-child"}, workflowId: "wf-1"};
  const preview = await copyAmbientWorkflow({...options, dryRun: true});
  await assert.rejects(copyAmbientWorkflow({...options, expectedReview: preview.review, dryRun: false, confirm: true}), /Review created workflow wf-stage/);
  assert.equal(calls.filter(call => call.method === "PUT").length, 1);
});

test("workflow copies preserve explicit execution mode and inherit the destination mode when unset", async () => {
  for (const [override, parent] of [[null, "active"], ["active", "dry_run"], ["dry_run", "active"]] as const) {
    const calls: Array<{method: string; path: string; body?: unknown}> = [];
    const source = runtime("prod", calls);
    const destination = runtime("stage", calls);
    const read = source.api.agentJSON.bind(source.api);
    source.api.agentJSON = async (method, path, body, opts) => {
      const view = await read(method, path, body, opts);
      return path.endsWith("/workflows/wf-1") ? {...view, mode: override ?? "dry_run", mode_override: override} : view;
    };
    let savedMode = override ?? parent;
    const dest = destination.api.agentJSON.bind(destination.api);
    destination.api.agentJSON = async (method, path, body, opts) => {
      if (path === "/api/ambient/agents/aa-stage") return {id: "aa-stage", mode: parent, requires_approval: true};
      const view = await dest(method, path, body, opts);
      return path.endsWith("/workflows/wf-stage") ? {...view, mode: savedMode, mode_override: override} : view;
    };
    const options = {source, destination, workflowId: "wf-1", childWorkflowIds: {"wf-child": "stage-child"}};
    const preview = await copyAmbientWorkflow({...options, dryRun: true});
    assert.equal(preview.mode, override ?? parent);
    assert.equal(preview.mode_override, override);
    const apply = () => copyAmbientWorkflow({...options, expectedReview: preview.review, dryRun: false, confirm: true});
    await apply();
    const created = calls.find(c => c.method === "PUT")!.body as Record<string, unknown>;
    assert.equal(Object.hasOwn(created, "mode"), override !== null);
    assert.equal(created.mode, override ?? undefined);
    savedMode = savedMode === "active" ? "dry_run" : "active";
    await assert.rejects(apply(), /Review created workflow wf-stage.*execution mode/);
  }
});

test("workflow apply rejects changed graph contents and child destinations before writing", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const options = {source, destination, workflowId: "wf-1", childWorkflowIds: {"wf-child": "stage-child"}};
  const preview = await copyAmbientWorkflow({...options, dryRun: true});
  const dest = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (method, path, body, opts) => path.endsWith("/other-child")
    ? {id: "other-child"} : dest(method, path, body, opts);
  const apply = {...options, expectedReview: preview.review, dryRun: false, confirm: true};
  await assert.rejects(copyAmbientWorkflow({...apply, childWorkflowIds: {"wf-child": "other-child"}}), /changed since review.*child_workflow_ids/);
  const read = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (method, path, body, opts) => {
    const view = await read(method, path, body, opts);
    if (path.endsWith("/workflows/wf-1")) view.workflow_graph.nodes[2].input.url = "https://changed.example";
    return view;
  };
  await assert.rejects(copyAmbientWorkflow(apply), /changed since review.*workflow_graph/);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("restricted workflow callers must resolve and match the destination readback", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const read = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => {
    const view = await read(...args);
    if (args[1].endsWith("/workflows/wf-1")) view.policy.allowed_caller_agent_ids = ["old"];
    return view;
  };
  const dest = destination.api.agentJSON.bind(destination.api);
  let wrongReadback = false;
  destination.api.agentJSON = async (...args) => {
    if (args[1] === "/api/agents/new") return {id: "new"};
    const view = await dest(...args);
    if (wrongReadback && args[1].endsWith("/workflows/wf-stage")) view.policy = {...view.policy, allowed_caller_agent_ids: []};
    return view;
  };
  const opts = {source, destination, workflowId: "wf-1", childWorkflowIds: {"wf-child": "stage-child"}};
  const missing = await copyAmbientWorkflow({...opts, dryRun: true});
  assert.equal(missing.caller_agent_bindings[0].source_id, "old");
  await assert.rejects(copyAmbientWorkflow({...opts, dryRun: false, confirm: true, expectedReview: missing.review}), /caller agent IDs/);
  assert.ok(calls.every(call => call.method === "GET"));
  const mapped = {...opts, callerAgentIds: {old: "new"}};
  const ready = await copyAmbientWorkflow({...mapped, dryRun: true});
  const apply = () => copyAmbientWorkflow({...mapped, dryRun: false, confirm: true, expectedReview: ready.review});
  assert.deepEqual((await apply()).created.verified.policy.allowed_caller_agent_ids, ["new"]);
  wrongReadback = true;
  await assert.rejects(apply(), /Caller agent permissions/);
});

test("standalone workflow recovery reuses its reviewed creation and refuses an unrelated same-name workflow", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  let key;
  let creations = 0;
  destination.api.agentJSON = async (method, path, body, opts) => {
    if (key && method === "GET" && path.startsWith("/api/ambient/workflows?")) return {items: [{name: "Nightly sync"}]};
    if (method !== "PUT") return request(method, path, body, opts);
    if (!key) {
      key = path;
      creations++;
      await request(method, path, body, opts);
      throw new Error("connection lost after commit");
    }
    assert.equal(opts.headers["If-Match"], "*");
    if (path !== key) throw new Error("no matching workflow creation receipt");
    return {id: "wf-stage", creation_replayed: true};
  };
  const options = {source, destination, workflowId: "wf-1", childWorkflowIds: {"wf-child": "stage-child"}};
  const preview = () => copyAmbientWorkflow({...options, dryRun: true});
  const apply = review => copyAmbientWorkflow({...options, dryRun: false, confirm: true, expectedReview: review});
  const first = await preview();
  await assert.rejects(apply(first.review), err => err.operationId === first.operation_id);
  const recovered = await apply(first.review);
  assert.equal(recovered.created.id, "wf-stage");
  assert.equal(recovered.replayed, true);
  const unrelated = await preview();
  assert.notEqual(unrelated.operation_id, first.operation_id);
  await assert.rejects(apply(unrelated.review), /no matching workflow creation receipt/);
  assert.equal(creations, 1);
});

test("file trigger copies require reviewed legacy decisions and verify destination origin scopes", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const rules = [
    {id: "typed", name: "Intake", source_type: "file", filter_mode: "origin_agent_id", filter_contains: "src"},
    {id: "old", name: "Legacy", source_type: "file", filter_contains: "src"},
    {id: "literal", name: "Text", source_type: "file", filter_mode: "text", filter_contains: "invoice"},
  ];
  const sourceRequest = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => {
    const view = await sourceRequest(...args);
    return args[1].endsWith("/workflows/wf-1") ? {...view, trigger_rules: rules} : view;
  };
  let drift = false;
  const destRequest = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (...args) => {
    if (args[1] === "/api/agents/dest") return {id: "dest"};
    const view = await destRequest(...args);
    if (drift && args[1].endsWith("/workflows/wf-stage")) {
      return {...view, trigger_rules: view.trigger_rules.map(rule => ({...rule, filter_mode: "text"}))};
    }
    return view;
  };
  const opts = {source, destination, workflowId: "wf-1", childWorkflowIds: {"wf-child": "stage-child"}};
  const unresolved = await copyAmbientWorkflow({...opts, dryRun: true});
  assert.deepEqual(unresolved.file_trigger_bindings.map(b => [b.rule_key, b.legacy]), [["typed", false], ["old", true]]);
  await assert.rejects(copyAmbientWorkflow({...opts, dryRun: false, confirm: true, expectedReview: unresolved.review}), /file_trigger_targets/);
  assert.ok(calls.every(call => call.method === "GET"));
  const mapped = {...opts, fileTriggerTargets: {typed: "dest", old: null}};
  const preview = await copyAmbientWorkflow({...mapped, dryRun: true});
  const apply = {...mapped, dryRun: false, confirm: true, expectedReview: preview.review};
  await copyAmbientWorkflow(apply);
  const write = calls.find(c => c.method === "PUT");
  assert.match(write.path, /\/file-filters\?if_absent=true$/);
  assert.deepEqual(write.body.trigger_rules.map(rule => [rule.filter_mode, rule.filter_contains]),
    [["origin_agent_id", "dest"], ["text", "src"], ["text", "invoice"]]);
  drift = true;
  await assert.rejects(copyAmbientWorkflow(apply), /Trigger rules differ/);
});

test("workflow readback reports graph and async drift on creation and keyed replay", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const read = destination.api.agentJSON.bind(destination.api);
  let replayed = false;
  destination.api.agentJSON = async (...args) => {
    if (args[0] === "PUT" && replayed) {
      assert.equal(args[3]?.headers?.["If-Match"], "*");
      return {id: "wf-stage", creation_replayed: true};
    }
    const result = await read(...args);
    if (args[1].endsWith("/workflows/wf-stage")) {
      const graph = structuredClone(result.workflow_graph);
      graph.edges = [{from: "safe", to: "loop"}];
      return {...result, workflow_graph: graph, workflow_async_enabled: true, workflow_async_override: null};
    }
    return result;
  };
  const options = {source, destination, workflowId: "wf-1", childWorkflowIds: {"wf-child": "stage-child"}};
  const preview = await copyAmbientWorkflow({...options, dryRun: true});
  for (replayed of [false, true]) {
    await assert.rejects(copyAmbientWorkflow({...options, operationId: preview.operation_id, expectedReview: preview.review,
      dryRun: false, confirm: true, replayOnly: replayed}), err => {
      assert.deepEqual(err.receipt, {operation_id: preview.operation_id, destination_id: "wf-stage", replayed,
        outcome: replayed ? "destination_changed" : "unverified",
        differing_fields: ["workflow_async_enabled", "workflow_async_override", "workflow_graph"]});
      return true;
    });
  }
  assert.equal(calls.filter(call => call.method === "PUT").length, 1);
});

test("workflow verification checks non-file trigger behavior, additions and removals after reordering", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const rules = [
    {name: "Inbox", source_type: "email", enabled: false, event_types: ["forward", "receive"], entity_types: ["email"]},
    {name: "Hook", source_type: "webhook", cooldown_seconds: 0, require_approval_override: false},
  ];
  const sourceRequest = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => {
    const view = await sourceRequest(...args);
    return args[1].endsWith("/workflows/wf-1") ? {...view, trigger_rules: rules} : view;
  };
  const destRequest = destination.api.agentJSON.bind(destination.api);
  let observed = [{...rules[1], id: "new"}, {...rules[0], event_types: ["receive", "forward"]}];
  destination.api.agentJSON = async (...args) => {
    const view = await destRequest(...args);
    return args[1].endsWith("/workflows/wf-stage") ? {...view, trigger_rules: observed} : view;
  };
  const options = {source, destination, workflowId: "wf-1", childWorkflowIds: {"wf-child": "stage-child"}};
  const preview = await copyAmbientWorkflow({...options, dryRun: true});
  const apply = {...options, expectedReview: preview.review, dryRun: false, confirm: true};
  assert.equal((await copyAmbientWorkflow(apply)).created.id, "wf-stage");
  for (const [rows, name, change] of [
    [[rules[0]], "Hook", "missing"],
    [[...rules, {...rules[1], name: "Unexpected"}], "Unexpected", "extra"],
    [[...rules, rules[0]], "Inbox", "extra"],
    [[{...rules[0], enabled: true}, rules[1]], "Inbox", "changed"],
    [[rules[0], {...rules[1], cooldown_seconds: 300}], "Hook", "changed"],
    [[rules[0], {...rules[1], require_approval_override: null}], "Hook", "changed"],
  ]) {
    observed = rows;
    await assert.rejects(copyAmbientWorkflow(apply), error => {
      assert.deepEqual(error.receipt.differing_fields, ["trigger_rules"]);
      assert.deepEqual(error.receipt.trigger_rule_differences, [{name, change}]);
      assert.ok(error.message.includes(name));
      return true;
    });
  }
});
