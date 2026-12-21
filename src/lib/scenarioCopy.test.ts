import assert from "node:assert/strict";
import test from "node:test";
import type { Runtime } from "../runtime.js";
import { copyScenario, recoverScenarioCreation, ScenarioCreationUnconfirmed } from "./scenarioCopy.js";
import { ApiHttpError } from "../client/http.js";

function runtime(profile: string, calls: Array<{ method: string; path: string; body?: unknown }>, conflict = false): Runtime {
  return {
    cfg: { activeProfileId: profile },
    api: {
      agentJSON: async (method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        if (path === "/api/agent-specs/source") return { current_revision: 3 };
        if (path === "/api/agent-specs/source/revisions/3/export") return {
          manifest_hash: "abc123",
          snapshot: {
            id: "source-id",
            tenant_id: "source-tenant",
            slug: "source-scenario",
            name: "Source Scenario",
            description: "Portable draft",
            segments: [
              { segment_key: "identity", title: "Identity", body_md: "Safe", id: "segment-id" },
              { segment_key: "workflow_design", payload: { workflows: [{ workflow_id: "source-wf", workflow_graph: {
                nodes: [{ id: "node-1", type: "tool_call", config: { tool_name: "source-tool",
                  bindings_json: JSON.stringify([{ to: "workflow_id", from: "literal:source-wf" }, { to: "file_id", from: "context.file" }]) } }],
                edges: [{ from: "node-1", to: "node-2" }],
              } }] } },
              { segment_key: "traceability", body_md: "prior evidence", payload: { run: "old-run" }, status: "complete" },
            ],
            requirements: [{ req_key: "REQ-1", title: "Requirement", priority: "must" }],
            slots: [{ slot_key: "main", kind: "agent", expected_name: "Agent", entity_id: "bound-id" }],
          },
        };
        if (path.startsWith("/api/agent-specs?q=")) return { items: conflict ? [{ slug: "source-scenario" }] : [] };
        if (path === "/api/agent-specs" && method === "POST") return { id: "destination-id", slug: "source-scenario" };
        if (path === "/api/agent-specs/destination-id") return { ...calls.find(call => call.method === "POST" && call.path === "/api/agent-specs")?.body as object, id: "destination-id" };
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Runtime;
}

test("Scenario copy previews without writes then creates a draft without source identities", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const preview = await copyScenario({ source, destination, specId: "source", dryRun: true });
  assert.equal(preview.would_create, true);
  assert.deepEqual(preview.excluded_evidence, ["traceability"]);
  assert.deepEqual(preview.rebinding_required.map(entry => entry.kind).sort(), ["mcp_tool", "workflow"]);
  assert.equal(calls.some((call) => call.method === "POST"), false);
  await assert.rejects(copyScenario({ source, destination, specId: "source", dryRun: false, confirm: true }), /revision from the Scenario copy preview/);
  const copied = await copyScenario({ source, destination, specId: "source", revision: preview.revision, expectedReview: preview.review, dryRun: false, confirm: true });
  const create = calls.find((call) => call.method === "POST" && call.path === "/api/agent-specs");
  assert.ok(create);
  const body = create.body as { status: string; segments: unknown[]; slots: unknown[] };
  assert.equal(body.status, "draft");
  assert.doesNotMatch(JSON.stringify(body), /source-tenant|source-id|bound-id|segment-id/);
  assert.doesNotMatch(JSON.stringify(body), /source-wf|source-tool|prior evidence|old-run/);
  const [identity, design, evidence] = (create.body as {segments: any[]}).segments;
  assert.equal(identity.body_md, "Safe");
  assert.deepEqual([evidence.status, evidence.payload, evidence.body_md], ["draft", {}, ""]);
  const [workflow] = design.payload.workflows;
  assert.equal(workflow.workflow_id, preview.rebinding_required.find(entry => entry.kind === "workflow")?.draft_ref);
  assert.equal(workflow.workflow_graph.nodes[0].id, "node-1");
  assert.deepEqual(workflow.workflow_graph.edges, [{from: "node-1", to: "node-2"}]);
  const [literal, expression] = JSON.parse(workflow.workflow_graph.nodes[0].config.bindings_json);
  assert.equal(literal.from, "literal:" + workflow.workflow_id);
  assert.equal(expression.from, "context.file");
  assert.equal((body.slots[0] as {status: string}).status, "planned");
  assert.equal(copied.created.id, "destination-id");
});

test("Scenario copy refuses destination conflicts", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  await assert.rejects(async () => copyScenario({
    source: runtime("prod", calls),
    destination: runtime("stage", calls, true),
    expectedReview: (await copyScenario({source: runtime("prod", calls), destination: runtime("stage", calls, true), specId: "source", dryRun: true})).review,
    specId: "source",
    revision: 3,
    dryRun: false,
    confirm: true,
  }), /already exists/);
  assert.equal(calls.some((call) => call.method === "POST"), false);
});

test("embedded configuration requiring repair stops a Scenario copy before writing", async () => {
  for (const config of [{ binding_json: "{invalid" }, { binding_json: JSON.stringify([{to: "api_key", from: "literal:test-value"}]) }]) {
    const calls: Array<{ method: string; path: string }> = [];
    const source = runtime("prod", calls);
    source.api.agentJSON = async <T>(): Promise<T> => ({ snapshot: {slug: "source-scenario", segments: [
      {segment_key: "workflow_design", payload: config},
    ]} }) as T;
    await assert.rejects(copyScenario({ source, destination: runtime("stage", calls), specId: "source",
      revision: 1, dryRun: false, confirm: true }), /configuration at|credential binding at/);
    assert.ok(calls.every(call => call.method === "GET"));
  }
});

test("Scenario verification checks draft identity, contents and empty bindings by reviewed row key", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  let drift = true;
  destination.api.agentJSON = async (...args) => {
    const view = await request(...args);
    if (!args[1].endsWith("/destination-id")) return view;
    if (drift) return {...view, id: "other", slug: "other", status: "active",
      segments: view.segments.slice(1), requirements: [{...view.requirements[0], title: "Edited"}],
      slots: [{...view.slots[0], binding: {entity_id: "old"}}]};
    return {...view, segments: [{segment_key: "new_section", status: "draft", body_md: "", payload: {}},
      ...view.segments.toReversed().map(row => ({...row, id: "generated"}))]};
  };
  const options = {source, destination, specId: "source", revision: 3, dryRun: false, confirm: true};
  options.expectedReview = (await copyScenario({...options,dryRun:true})).review;
  await assert.rejects(copyScenario(options), error => {
    assert.equal(error.destinationId, "destination-id");
    assert.deepEqual(error.differingFields, ["id", "slug", "status", "segments", "requirements", "slots"]);
    return true;
  });
  drift = false;
  const checks = calls.length;
  const result = await copyScenario({...options, verifyDestinationId: "destination-id"});
  assert.equal(result.created.id, "destination-id");
  assert.deepEqual(calls.slice(checks).map(call => [call.method, call.path]), [
    ["GET", "/api/agent-specs/source/revisions/3/export"], ["GET", "/api/agent-specs/destination-id"],
  ]);
});

test("Scenario creation without a destination ID never verifies by slug", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (...args) => args[0] === "POST" ? {slug: "source-scenario"} : request(...args);
  const source = runtime("prod", calls);
  const {review} = await copyScenario({source, destination, specId: "source", dryRun: true});
  await assert.rejects(copyScenario({source, destination, specId: "source", revision: 3, expectedReview: review,
    dryRun: false, confirm: true}), /check the original creation operation/i);
  assert.ok(calls.every(call => !call.path.endsWith("/source-scenario")));
});

test("a lost Scenario create response recovers only its reviewed operation and draft", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  let receipt: {operation_id: string; spec_id: string; review_digest: string};
  let writes = 0;
  let deleted = false;
  destination.api.agentJSON = async (...args) => {
    const [method, path, body, opts] = args;
    if (method === "POST") {
      assert.equal(opts?.retryStaleSocket, false);
      const created = await request(...args);
      const {creation_operation_id, creation_review_digest} = body as Record<string, string>;
      receipt = {operation_id: creation_operation_id, spec_id: created.id, review_digest: creation_review_digest};
      writes++;
      throw new Error("response lost");
    }
    if (path.includes("/creation-operations/")) return receipt;
    if (path.endsWith("/destination-id") && deleted) throw new ApiHttpError("deleted", 404);
    return request(...args);
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", specId: "source", dryRun: true};
  const preview = await copyScenario(options);
  const reviewed = {...options, revision: preview.revision, expectedReview: preview.review};
  await assert.rejects(copyScenario({...reviewed, dryRun: false, confirm: true, creationOperationId: preview.creation_operation_id}),
    (error) => error instanceof ScenarioCreationUnconfirmed && error.operationId === preview.creation_operation_id);
  await assert.rejects(copyScenario({...reviewed, recoverCreationId: "e9981dfe-587a-4972-b909-fdf9b83b221b"}), /receipt does not match/);
  const recovery = {...reviewed, recoverCreationId: preview.creation_operation_id};
  const result = await copyScenario(recovery);
  assert.equal(result.created?.id, "destination-id");
  assert.equal(result.recovered, true);
  source.api.agentJSON = async () => {throw new Error("source unavailable");};
  const readOnly = () => recoverScenarioCreation(destination, "b", preview.slug, preview.creation_operation_id, preview.review);
  const recovered = await readOnly();
  assert.equal(recovered.destination_id, "destination-id");
  assert.equal(recovered.creation_state, "recorded");
  assert.equal(recovered.draft_state, "matching");
  assert.equal(recovered.draft_verified, true);
  const previous = destination.api.agentJSON;
  destination.api.agentJSON = async (...args) => args[1].endsWith("/destination-id")
    ? {...await previous(...args), description: "Changed draft"} : previous(...args);
  const changed = await readOnly();
  assert.equal(changed.draft_state, "changed");
  assert.equal(changed.draft_verified, false);
  await assert.rejects(recoverScenarioCreation(destination, "other-tenant", preview.slug, preview.creation_operation_id, preview.review),
    /destination differs/);
  deleted = true;
  const retired = await readOnly();
  assert.equal(retired.draft_state, "missing");
  assert.equal(writes, 1);
});

test("Scenario review binds both platform contexts and the portable draft independently of export time", async () => {
  const calls: Array<{ method: string; path: string }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  Object.assign(source.cfg, {apiBaseUrl: "https://source-api.test", agentBaseUrl: "https://source-agent.test"});
  Object.assign(destination.cfg, {apiBaseUrl: "https://dest-api.test", agentBaseUrl: "https://dest-agent.test"});
  const read = source.api.agentJSON.bind(source.api);
  let description = "Reviewed draft";
  let exportCount = 0;
  source.api.agentJSON = async (...args) => {
    const view = await read(...args);
    return args[1].endsWith("/export") ? {...view, manifest_hash: String(++exportCount), snapshot: {...view.snapshot, description}} : view;
  };
  const options = {source, destination, specId: "source", sourceTenantId: "a", destinationTenantId: "b", revision: 3};
  const {review} = await copyScenario({...options, dryRun: true});
  assert.deepEqual((await copyScenario({...options, dryRun: true})).review, review);
  const apply = {...options, dryRun: false, confirm: true, expectedReview: review};
  for (const changed of [{sourceTenantId: "other"}, {destinationTenantId: "other"}, {newSlug: "different"}]) {
    await assert.rejects(copyScenario({...apply, ...changed}), /changed since review/);
  }
  for (const cfg of [source.cfg, destination.cfg]) {
    for (const field of ["activeProfileId", "apiBaseUrl", "agentBaseUrl"] as const) {
      const saved = cfg[field];
      cfg[field] = "different";
      await assert.rejects(copyScenario(apply), /changed since review/);
      cfg[field] = saved;
    }
  }
  description = "Revised after preview";
  await assert.rejects(copyScenario(apply), /changed since review.*draft/);
  assert.ok(calls.every(call => call.method === "GET"));
  description = "Reviewed draft";
  assert.equal((await copyScenario(apply)).created.id, "destination-id");
});
