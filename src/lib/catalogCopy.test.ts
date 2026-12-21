import { copySkill } from "./skillCopy.js";
import assert from "node:assert/strict";
import test from "node:test";
import type { Runtime } from "../runtime.js";
import { copyCatalog, reconcileCatalogScenarios } from "./catalogCopy.js";

function runtime(profile: string, calls: Array<{ method: string; path: string; body?: unknown }>, conflict = false): Runtime {
  const governance = {data_classification:"public",personal:false};
  let enabled: boolean | undefined;
  return {
    cfg: { activeProfileId: profile, client: { updatedBy: "test" } },
    api: {
      agentJSON: async (method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        if (path.includes("/revisions/") && path.endsWith("/export")) return { manifest_hash: "hash", snapshot: { slug: "spec", name: "Spec", segments: [], requirements: [], slots: [] } };
        if (path === "/api/agent-specs/spec") return { current_revision: 1 };
        if (path === "/api/agent-specs?q=spec&limit=200") return { items: [] };
        if (path === "/api/agent-specs" && method === "POST") return { id: "spec-new" };
        if (path === "/api/agent-specs/spec-new") return { ...calls.find(call => call.method === "POST" && call.path === "/api/agent-specs")?.body as object, id: "spec-new" };
        if (path === "/api/mcp-tools/servers/s1") return { id: "s1", name: "ERP", endpoint: "https://erp.example/mcp", header_mappings: [] };
        if (path === "/api/mcp-tools/servers/s1/credential-profiles") return { items: [] };
        if (path.startsWith("/api/mcp-tools/servers?q=")) return { items: [] };
        if (path === "/api/mcp-tools/servers/create-only" && method === "POST") return { id: "s2" };
        if (path === "/api/mcp-tools/servers/s2") return { ...calls.find(c => c.path.endsWith("/create-only"))?.body as object, id: "s2" };
        if (path === "/api/skills?ids=skill&limit=1") return { items: profile === "prod" ? [{ id: "skill", ...governance, description: "Skill", instruction: "Use" }] : (conflict || enabled !== undefined ? [{ id: "skill", ...governance, created_at:"2026-01-01T00:00:00Z", enabled }] : []) };
        if (path === "/api/skill-files/tree?scope=catalog&path=skill") return { root: { path: "skill/SKILL.md", kind: "file" } };
        if (path.includes("skill%2FSKILL.md")) return { content: "---\nname: skill\n---\nUse" };
        if (path === "/api/skills?ids=skill&limit=1") return { items: conflict ? [{ id: "skill" }] : [] };
        if (path === "/api/skills" && method === "POST") {enabled = false;return {id:"skill",...governance,enabled,created_at:"2026-01-01T00:00:00Z"};}
        if (path === "/api/skills/activate-verified/governance" && method === "POST") {enabled=true; return {id:"skill",...governance,enabled,created_at:"2026-01-01T00:00:00Z"};}
        if (path === "/api/skill-files/content" && method === "PUT") return { ok: true };
        if (path === "/api/agents/a1") return { id: "a1", name: "Workflow Agent", goal_prompt: "Run", agent_type: "workflow", skill_ids: [] };
        if (path.startsWith("/api/agents?q=")) return { items: conflict ? [{ id: "a-stage", name: "Workflow Agent" }] : [] };
        if (path === "/api/agents" && method === "POST") return { id: "a-stage" };
        if (path === "/api/agents/a-stage") return { ...calls.find(c => c.method === "POST" && c.path === "/api/agents")?.body as object, id: "a-stage" };
        if (path === "/api/ambient/agents/aa-1") return { id: "aa-1", agent_id: "a1", name: "Ambient", mode: "active", max_runs_per_hour: 5, max_tokens_per_day: 6000, max_tokens_per_run: 0, requires_approval: true };
        if (path.startsWith("/api/ambient/agents?q=")) return { items: conflict ? [{ id: "aa-stage", name: "Ambient" }] : [] };
        if (path === "/api/ambient/agents" && method === "POST") return { id: "aa-stage" };
        if (path === "/api/ambient/agents/aa-stage") return { ...calls.find(call => call.path === "/api/ambient/agents" && call.method === "POST")?.body as object, workflow_async_override: false, id: "aa-stage", mode: "active", enabled: false, max_runs_per_hour: 5, max_tokens_per_day: 6000, max_tokens_per_run: 0, requires_approval: true };
        if (path === "/api/ambient/workflows/wf-1") return { id: "wf-1", ambient_agent_id: "aa-1", name: "Nightly", data_classification: "internal", workflow_graph: {}, policy: {}, trigger_rules: [] };
        if (path.startsWith("/api/ambient/workflows?ambient_agent_id=")) return { items: [] };
        if (path.startsWith("/api/ambient/agents/aa-stage/workflow-creations/") && method === "PUT") return { id: "wf-stage" };
        if (path === "/api/ambient/workflows/wf-stage") return { id: "wf-stage", workflow_graph: {}, workflow_async_enabled: false, workflow_async_override: false, mode: "active", data_classification: "internal", enabled: false, requires_approval: true };
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Runtime;
}

test("catalog copy applies resources in dependency order", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const preview = await copyCatalog({ source, destination, mcpServers: ["s1"], skills: ["skill"], agents: ["a1"], ambientAgents: ["aa-1"], workflows: ["wf-1"], scenarios: ["spec"], dryRun: true });
  assert.equal(preview.conflicts.length, 0);
  assert.deepEqual(preview.resources.filter(p=>p.depends_on).map(p=>p.depends_on),[{kind:"agent",id:"a1"},{kind:"ambient-agent",id:"aa-1"}]);
  assert.ok(!calls.some((call) => call.method === "POST" || call.method === "PUT"), JSON.stringify(calls));
  const copied = await copyCatalog({ source, destination, mcpServers: ["s1"], skills: ["skill"], agents: ["a1"], ambientAgents: ["aa-1"], workflows: ["wf-1"], scenarios: ["spec"], scenarioReviews: preview.scenario_reviews, scenarioRevisions: preview.scenario_revisions, skillReviews: preview.skill_reviews, mcpServerReviews: preview.mcp_server_reviews, agentReviews: preview.agent_reviews, ambientReviews: preview.ambient_reviews, dryRun: false, confirm: true });
  assert.deepEqual(copied.applied.map((item) => item.kind), ["mcp-server", "skill", "agent", "ambient-agent", "workflow", "scenario"]);
  assert.equal(calls.filter((call) => call.method === "POST").length, 6);
  assert.equal((calls.find(c=>c.method==="POST" && c.path==="/api/ambient/agents")?.body as {agent_id:string}).agent_id,"a-stage");
});

test("catalog copy aborts on conflict before any writes", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls, true);
  const preview = await copyCatalog({source, destination, skills: ["skill"], dryRun: true});
  await assert.rejects(() => copyCatalog({ source, destination, skills: ["skill"], skillReviews: preview.skill_reviews, dryRun: false, confirm: true }), /conflicts/);
  assert.equal(calls.some((call) => call.method === "POST" || call.method === "PUT"), false);
});

test("catalog apply and resume use the Scenario revision from the original preview", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  let latest = 3;
  let interrupt = true;
  const sourceRequest = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (method, path, body, opts) => {
    if (path === "/api/agent-specs/spec") return {current_revision: latest};
    const revision = path.match(/\/revisions\/(\d+)\/export$/)?.[1];
    if (revision) return {snapshot: {slug: "spec", name: "Version " + revision}};
    return sourceRequest(method, path, body, opts);
  };
  const destRequest = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (method, path, body, opts) => {
    if (interrupt && method === "POST" && path === "/api/agents") throw new Error("interrupted");
    return destRequest(method, path, body, opts);
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", agents: ["a1"], scenarios: ["spec"]};
  const preview = await copyCatalog({...options, dryRun: true});
  assert.deepEqual(preview.scenario_revisions, {spec: 3});
  latest++;
  await assert.rejects(copyCatalog({...options, agentReviews: preview.agent_reviews, dryRun: false, confirm: true}), /scenario_revisions/);
  assert.ok(calls.every(call => call.method === "GET"));
  const stopped = await copyCatalog({...options, scenarioReviews: preview.scenario_reviews, scenarioRevisions: preview.scenario_revisions, agentReviews: preview.agent_reviews, ambientReviews: preview.ambient_reviews, dryRun: false, confirm: true});
  assert.equal(stopped.failed_resource.kind, "agent");
  assert.deepEqual(stopped.scenario_revisions, {spec: 3});
  interrupt = false;
  latest++;
  const resume = {...options, resumeFrom: stopped, dryRun: false, confirm: true};
  await assert.rejects(copyCatalog({...resume, scenarioRevisions: {spec: latest}}), /differs from the resume receipt/);
  const finished = await copyCatalog(resume);
  assert.equal(finished.failed_resource, undefined);
  const drafts = calls.filter(call => call.method === "POST" && call.path === "/api/agent-specs");
  assert.deepEqual(drafts.map(call => (call.body as {name: string}).name), ["Version 3"]);
});

test("interrupted catalog copies retain confirmed destination IDs across create and verification failures", async () => {
  for (const failAt of ["create", "verify"]) {
    const writes: string[] = [];
    const source = { cfg: { activeProfileId: "from" }, api: { agentJSON: async (_method, path) => ({ name: path.split("/").pop() }) } } as Runtime;
    const destination = { cfg: { activeProfileId: "to" }, api: { agentJSON: async (method, path, body, opts) => {
      if (path.includes("?q=")) return { items: [] };
      if (method === "POST") {
        writes.push(body.name);
        assert.equal(opts.retryStaleSocket, false);
        if (body.name === "two" && failAt === "create") throw new Error("connection closed");
        return { id: "dst-" + body.name };
      }
      if (path.endsWith("dst-two") && failAt === "verify") throw new Error("lookup failed");
      const name = path.split("/").pop().replace("dst-", "");
      return {id: "dst-" + name, name, agent_type: "chat", enabled: false, skill_ids: []};
    } } } as Runtime;
    const options = {source, destination, agents: ["one", "two", "three"]};
    const preview = await copyCatalog({...options, dryRun: true});
    const result = await copyCatalog({...options, agentReviews: preview.agent_reviews, dryRun: false, confirm: true});
    assert.equal(result.partial_success, true);
    assert.deepEqual(result.applied, [{ kind: "agent", id: "one", destination_id: "dst-one" }]);
    assert.equal(result.failed_resource.id, "two");
    assert.equal(result.failed_resource.outcome, failAt === "create" ? "unconfirmed" : "created");
    assert.equal(result.failed_resource.destination_id, failAt === "verify" ? "dst-two" : undefined);
    assert.deepEqual(result.unattempted, [{ kind: "agent", id: "three" }]);
    assert.deepEqual(writes, ["one", "two"]);
  }
});

test("a fresh catalog copy reuses a renamed parent from the interrupted receipt", async () => {
  const calls: Array<{method:string; path:string; body?:unknown}> = [];
  const source = runtime("prod",calls);
  const destination = runtime("stage",calls);
  const agentJSON = destination.api.agentJSON.bind(destination.api);
  let interrupt = true;
  destination.api.agentJSON = async <T>(...args: Parameters<typeof agentJSON>): Promise<T> => {
    const [method,path] = args;
    if (!interrupt && path === "/api/agents/a-stage") return {id:"a-stage",name:"Renamed"} as T;
    if (interrupt && method === "POST" && path === "/api/ambient/agents") throw new Error("interrupted");
    return agentJSON<T>(...args);
  };
  const options = {source,destination,sourceTenantId:"tenant-a",destinationTenantId:"tenant-b",agents:["a1"],ambientAgents:["aa-1"],dryRun:false,confirm:true};
  const preview = await copyCatalog({...options, dryRun: true});
  const receipt = await copyCatalog({...options, agentReviews: preview.agent_reviews, ambientReviews: preview.ambient_reviews});
  assert.equal(receipt.failed_resource.kind,"ambient-agent");
  interrupt = false;
  const resumeFrom = { ...receipt, source_tenant_id:"tenant-a", destination_tenant_id:"tenant-b" };
  await assert.rejects(copyCatalog({...options,destinationTenantId:"tenant-c",resumeFrom}),/profile or tenant/);
  calls.length=0;
  const finished = await copyCatalog({...options,resumeFrom});
  assert.equal(finished.failed_resource,undefined);
  const writes = calls.filter(call => call.method === "POST");
  assert.deepEqual(writes.map(call=>call.path),["/api/ambient/agents"]);
  assert.equal((writes[0].body as {agent_id:string}).agent_id,"a-stage");
});

test("duplicate catalog selections stop preview and apply before the first lookup", async () => {
  const calls: Array<{ method: string; path: string }> = [];
  const options = { source: runtime("prod", calls), destination: runtime("stage", calls), agents: ["same", " same "] };
  for (const dryRun of [true, false]) {
    await assert.rejects(copyCatalog({ ...options, dryRun, confirm: true }), /Duplicate catalog selection: agent:same/);
  }
  assert.deepEqual(calls, []);
  const agentJSON = options.source.api.agentJSON.bind(options.source.api);
  options.source.api.agentJSON = async <T>(...args: Parameters<typeof agentJSON>): Promise<T> =>
    args[1] === "/api/agents/skill" ? {id: "skill", name: "Workflow Agent"} as T : agentJSON<T>(...args);
  const separateKinds = await copyCatalog({ ...options, agents: ["skill"], skills: ["skill"], dryRun: true });
  assert.equal(separateKinds.resource_count, 2);
});

test("resume preserves confirmed resources and their header mappings after repeated interruptions", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const sourceRead = source.api.agentJSON.bind(source.api);
  const header = {header_name: "Authorization", credential_key: "token", value_prefix: "Bearer "};
  source.api.agentJSON = async (method, path, body, opts) => {
    const result = await sourceRead(method, path, body, opts);
    return path.endsWith("/servers/s1") ? {...result, header_mappings: [{...header, credential_id: "source-only"}]} : result;
  };
  const write = destination.api.agentJSON.bind(destination.api);
  let interrupted = true;
  destination.api.agentJSON = async (method, path, body, opts) => {
    if (interrupted && method === "POST" && path === "/api/agents") throw new Error("interrupted");
    return write(method, path, body, opts);
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b",
    mcpServers: ["s1"], skills: ["skill"], agents: ["a1"], dryRun: false, confirm: true};
  const preview = await copyCatalog({...options, dryRun: true});
  const stopped = await copyCatalog({...options, skillReviews: preview.skill_reviews, mcpServerReviews: preview.mcp_server_reviews, agentReviews: preview.agent_reviews});
  assert.deepEqual(stopped.applied, [
    {kind: "mcp-server", id: "s1", destination_id: "s2", headers_to_rebind: [header]},
    {kind: "skill", id: "skill", destination_id: "skill"},
  ]);
  const stoppedAgain = await copyCatalog({...options, resumeFrom: stopped});
  assert.equal(stoppedAgain.partial_success, true);
  assert.deepEqual(stoppedAgain.applied, stopped.applied);
  interrupted = false;
  const finished = await copyCatalog({...options, mcpServers: [], skills: [], resumeFrom: stoppedAgain});
  assert.deepEqual(finished.applied.slice(0, 2), stopped.applied);
  assert.equal(finished.applied[2].destination_id, "a-stage");
  assert.equal(calls.filter(c => c.method === "POST" && c.path.endsWith("/create-only")).length, 1);
});

test("catalog resolves selected child workflows before their callers and blocks cycles before writes", async () => {
  let cycle = true;
  const writes: string[] = [];
  const saved = new Map<string, object>();
  const source = {cfg: {activeProfileId: "from"}, api: {agentJSON: async (_method, path) => {
    const id = path.split("/").pop();
    const target = id === "parent" ? "child" : cycle ? "parent" : undefined;
    return {id, name: id, mode_override: "dry_run", mode: "dry_run", data_classification: "internal", requires_approval_override: true,
      workflow_graph: {nodes: target ? [{id: "call", type: "trigger_workflow", config: {target_workflow_id: target}}] : []},
      policy: target ? {allowed_child_workflow_ids: [target]} : {}};
  }}} as Runtime;
  const destination = {cfg: {activeProfileId: "to"}, api: {agentJSON: async (method, path, body) => {
    if (method === "GET" && path.includes("?")) return {items: []};
    if (method === "PUT") {
      writes.push(body.name);
      const id = "dst-" + body.name;
      saved.set(id, {...body, id, workflow_async_override: body.workflow_async_enabled, mode_override: body.mode, requires_approval_override: true});
      return {id};
    }
    return saved.get(path.split("/").pop());
  }}} as Runtime;
  const options = {source, destination, ambientAgentId: "dest-agent", workflows: ["parent", "child"], dryRun: false, confirm: true};
  const cyclic = await copyCatalog({...options, dryRun: true});
  await assert.rejects(copyCatalog({...options, ambientReviews: cyclic.ambient_reviews}), /Cyclic child workflow/);
  assert.deepEqual(writes, []);
  cycle = false;
  const preview = await copyCatalog({...options, dryRun: true});
  const copied = await copyCatalog({...options, agentReviews: preview.agent_reviews, ambientReviews: preview.ambient_reviews});
  assert.deepEqual(writes, ["child", "parent"]);
  assert.deepEqual(copied.applied.map(r => r.destination_id), ["dst-child", "dst-parent"]);
  const parent = saved.get("dst-parent");
  assert.deepEqual(parent.policy.allowed_child_workflow_ids, ["dst-child"]);
  assert.equal(parent.workflow_graph.nodes[0].config.target_workflow_id, "dst-child");
});

test("catalog checks budgets before the first write and again before a resumed ambient copy", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", agents: ["a1"], ambientAgents: ["aa-1"]};
  const preview = await copyCatalog({...options, dryRun: true});
  const read = source.api.agentJSON.bind(source.api);
  let budget = 0;
  source.api.agentJSON = async (method, path, body, opts) => {
    const view = await read(method, path, body, opts);
    return path.endsWith("/ambient/agents/aa-1") ? {...view, max_runs_per_hour: budget} : view;
  };
  const apply = {...options, agentReviews: preview.agent_reviews, ambientReviews: preview.ambient_reviews, dryRun: false, confirm: true};
  await assert.rejects(copyCatalog(apply), /changed since review.*max_runs_per_hour/);
  assert.ok(calls.every(c => c.method === "GET"));
  budget = 5;
  const write = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (method, path, body, opts) => {
    if (method === "POST" && path === "/api/agents") budget = 0;
    return write(method, path, body, opts);
  };
  const interrupted = await copyCatalog(apply);
  assert.deepEqual(interrupted.applied.map(row => row.destination_id), ["a-stage"]);
  assert.equal(interrupted.failed_resource.kind, "ambient-agent");
  assert.match(interrupted.failed_resource.detail, /max_runs_per_hour/);
  assert.deepEqual(interrupted.ambient_reviews, preview.ambient_reviews);
  await assert.rejects(copyCatalog({...options, dryRun: false, confirm: true, resumeFrom: interrupted}), /max_runs_per_hour/);
  assert.deepEqual(calls.filter(c => c.method === "POST").map(c => c.path), ["/api/agents"]);
});

test("resuming only the unattempted items retains the unresolved failure until explicitly skipped", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const failure = {kind: "agent", id: "middle", outcome: "unconfirmed", detail: "lost response"};
  const prior = {source_profile_id: "prod", destination_profile_id: "stage", source_tenant_id: "a", destination_tenant_id: "b",
    applied: [], failed_resource: failure, unattempted: [{kind: "agent", id: "a1"}]};
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", dryRun: false, confirm: true};
  const preview = await copyCatalog({...options, agents: ["a1"], resumeFrom: prior, dryRun: true});
  const resumed = await copyCatalog({...options, agents: ["a1"], agentReviews: preview.agent_reviews, resumeFrom: prior});
  assert.deepEqual(resumed.failed_resource, failure);
  assert.equal(resumed.applied[0].destination_id, "a-stage");
  assert.equal(resumed.incomplete, true);
  const resolved = await copyCatalog({...options, resumeFrom: resumed, skipFailed: ["agent:middle"]});
  assert.equal(resolved.incomplete, false);
  assert.deepEqual(resolved.skipped, [failure]);
  assert.deepEqual(resolved.unresolved, []);
});

test("catalog recovers a committed workflow with its keyed receipt and rebinds a selected caller", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const read = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => {
    const view = await read(...args);
    if (args[1].endsWith("/workflows/wf-1")) {
      view.policy = {allowed_caller_agent_ids: ["a1"]};
      view.trigger_rules = [{id: "file", source_type: "file", name: "Intake", filter_mode: "origin_agent_id", filter_contains: "a1"}];
    }
    return view;
  };
  let committed;
  let attempts = 0;
  const dest = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (method, path, body, request) => {
    if (method === "PUT" && path.includes("/workflow-creations/")) {
      attempts++;
      assert.equal(request.retryStaleSocket, false);
      assert.ok(path.endsWith("?if_absent=true"));
      assert.deepEqual(body.policy.allowed_caller_agent_ids, ["a-stage"]);
      assert.equal(body.trigger_rules[0].filter_contains, "a-stage");
      if (committed) {
        assert.equal(path, committed.path);
        assert.deepEqual(body, committed.body);
        assert.equal(request.headers["If-Match"], "*");
        return {id: "wf-stage", creation_replayed: true};
      }
      committed = {path, body};
      throw new Error("response lost after commit");
    }
    if (committed && path.includes("/workflows?")) return {items: [{name: "Nightly"}]};
    const result = await dest(method, path, body, request);
    if (path.endsWith("/workflows/wf-stage")) {
      result.policy = committed.body.policy;
      result.trigger_rules = committed.body.trigger_rules;
    }
    return result;
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b",
    agents: ["a1"], workflows: ["wf-1"], ambientAgentId: "aa-stage"};
  const preview = await copyCatalog({...options, dryRun: true});
  const stopped = await copyCatalog({...options, agentReviews: preview.agent_reviews, ambientReviews: preview.ambient_reviews, dryRun: false, confirm: true});
  assert.equal(stopped.failed_resource.operation_id, preview.workflow_operation_ids["wf-1"]);
  const resumed = await copyCatalog({...options, agents: [], resumeFrom: stopped, dryRun: false, confirm: true});
  assert.equal(resumed.incomplete, false);
  assert.deepEqual(resumed.applied.map(row => row.destination_id), ["a-stage", "wf-stage"]);
  assert.equal(resumed.applied[1].result.replayed, true);
  assert.equal(attempts, 2);
});

test("reselecting an agent with a created ID verifies that same agent without a second create", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  let corrected = false;
  destination.api.agentJSON = async (...args) => {
    const row = await request(...args);
    return args[1] === "/api/agents/a-stage" ? {...row, enabled: !corrected} : row;
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", agents: ["a1"], dryRun: false, confirm: true};
  const preview = await copyCatalog({...options, dryRun: true});
  const stopped = await copyCatalog({...options, agentReviews: preview.agent_reviews});
  assert.equal(stopped.failed_resource.destination_id, "a-stage");
  corrected = true;
  const finished = await copyCatalog({...options, resumeFrom: stopped});
  assert.equal(finished.incomplete, false);
  assert.deepEqual(finished.unresolved, []);
  assert.deepEqual(finished.applied.map(row => row.destination_id), ["a-stage"]);
  assert.equal(calls.filter(c => c.method === "POST").length, 1);
});

test("a catalog resumes its staged skill and reconciles a standalone repair", async () => {
  for (const repaired of [false, true]) {
    const calls = [];
    const source = runtime("prod", calls);
    const destination = runtime("stage", calls);
    const request = destination.api.agentJSON.bind(destination.api);
    let interrupt = true;
    let manifestChecks = 0;
    destination.api.agentJSON = async (...args) => {
      if (interrupt && args[1].includes("skill%2FSKILL.md")) {
        interrupt = false;
        throw new Error("read interrupted");
      }
      if (args[1] === "/api/skills/verify-staged/governance") {
        assert.equal(args[2].expected_enabled, true);
        assert.deepEqual(args[2].files.map(f => f.path), ["skill/SKILL.md"]);
        manifestChecks++;
        return {};
      }
      return request(...args);
    };
    const options = {source, destination, skills: ["skill"], sourceTenantId: "a", destinationTenantId: "b", confirm: true};
    const first = await copyCatalog({...options, dryRun: true});
    const stopped = await copyCatalog({...options, skillReviews: first.skill_reviews, dryRun: false});
    assert.ok(stopped.failed_resource.resume_token);
    if (repaired) await copySkill({...options, skillId: "skill", dryRun: false, resumeToken: stopped.failed_resource.resume_token});
    const preview = await copyCatalog({...options, resumeFrom: stopped, dryRun: true});
    assert.deepEqual(preview.conflicts, []);
    const completed = await copyCatalog({...options, resumeFrom: stopped, dryRun: false});
    assert.deepEqual(completed.unresolved, []);
    assert.deepEqual(completed.applied.map(row => row.destination_id), ["skill"]);
    assert.equal(calls.filter(c => c.method === "POST" && c.path === "/api/skills").length, 1);
    assert.equal(calls.filter(c => c.path === "/api/skills/activate-verified/governance").length, 1);
    assert.equal(manifestChecks, repaired ? 1 : 0);
  }
});

test("a changed agent goal blocks the entire catalog before the first write", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const options = {source, destination: runtime("stage", calls), skills: ["skill"], agents: ["a1"]};
  const preview = await copyCatalog({...options, dryRun: true});
  const request = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => {
    const row = await request(...args);
    return args[1] === "/api/agents/a1" ? {...row, goal_prompt: "Changed"} : row;
  };
  await assert.rejects(copyCatalog({...options, agentReviews: preview.agent_reviews, skillReviews: preview.skill_reviews, dryRun: false, confirm: true}), /goal_prompt/);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("catalog preflights MCP reviews before writes and resumes an unverified server by ID", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", mcpServers: ["s1"], skills: ["skill"]};
  const preview = await copyCatalog({...options, dryRun: true});
  await assert.rejects(copyCatalog({...options, dryRun: false, confirm: true}), /mcp_server_reviews/);
  const apply = {...options, skillReviews: preview.skill_reviews, mcpServerReviews: preview.mcp_server_reviews, dryRun: false, confirm: true};
  await assert.rejects(copyCatalog({...apply, mcpServerReviews: {s1: {...preview.mcp_server_reviews.s1, endpoint: "0".repeat(64)}}}), /changed since review.*endpoint/);
  assert.ok(calls.every(call => call.method === "GET"));
  const read = destination.api.agentJSON.bind(destination.api);
  let changed = true;
  destination.api.agentJSON = async (...args) => {
    const view = await read(...args);
    if (changed && args[1].endsWith("/servers/s2")) return {...view, transport_type: "SSE"};
    if (args[1].includes("/servers?q=") && calls.some(call => call.path.endsWith("/create-only"))) {
      return {items: [{id: "s2", name: "ERP"}]};
    }
    return view;
  };
  const stopped = await copyCatalog(apply);
  assert.equal(stopped.failed_resource.outcome, "unverified");
  assert.equal(stopped.failed_resource.destination_id, "s2");
  assert.deepEqual(stopped.failed_resource.differing_fields, ["transport_type"]);
  assert.deepEqual(stopped.unattempted, [{kind: "skill", id: "skill"}]);
  changed = false;
  const resumed = await copyCatalog({...options, dryRun: false, confirm: true, resumeFrom: stopped});
  assert.equal(resumed.incomplete, false);
  assert.deepEqual(resumed.applied.map(row => row.destination_id), ["s2", "skill"]);
  assert.equal(calls.filter(call => call.method === "POST" && call.path.endsWith("/create-only")).length, 1);
});

test("MCP name and endpoint collisions on later catalog pages stop the batch before its first write", async () => {
  for (const collision of ["name", "endpoint"]) {
    const calls = [];
    const source = runtime("prod", calls);
    const destination = runtime("stage", calls);
    const read = destination.api.agentJSON.bind(destination.api);
    const target = "https://erp.example/mcp";
    let exists = false;
    destination.api.agentJSON = async (method, path, body, opts) => {
      if (!path.startsWith("/api/mcp-tools/servers?q=")) return read(method, path, body, opts);
      const params = new URL(path, "https://fixture.invalid").searchParams;
      const q = params.get("q");
      if (q !== (collision === "name" ? "ERP" : target)) return {items: []};
      if (params.get("offset") === "0") return {items: [{server_name: "ERP Archive", target: target + "/old"}],
        pagination: {has_more: true, next_offset: 1}};
      assert.equal(params.get("offset"), "1");
      return {items: exists ? [{server_name: collision === "name" ? "ERP" : "Another", target: collision === "endpoint" ? target : "https://elsewhere.invalid"}] : [],
        pagination: {has_more: false}};
    };
    const options = {source, destination, mcpServers: ["s1"], skills: ["skill"]};
    const clean = await copyCatalog({...options, dryRun: true});
    assert.deepEqual(clean.conflicts, []);
    exists = true;
    const preview = await copyCatalog({...options, dryRun: true});
    assert.deepEqual(preview.conflicts, ["ERP"]);
    await assert.rejects(copyCatalog({...options, dryRun: false, confirm: true, skillReviews: clean.skill_reviews,
      mcpServerReviews: clean.mcp_server_reviews}), /destination conflicts/);
    assert.ok(calls.every(call => call.method === "GET"));
  }
});

test("catalog skill content changes stop an earlier MCP registration during preflight", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const options = {source, destination, mcpServers: ["s1"], skills: ["skill"]};
  const preview = await copyCatalog({...options, dryRun: true});
  const apply = {...options, dryRun: false, confirm: true, mcpServerReviews: preview.mcp_server_reviews};
  await assert.rejects(copyCatalog(apply), /skill_reviews/);
  const read = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => {
    const view = await read(...args);
    return args[1].includes("skill%2FSKILL.md") ? {...view, content: view.content.replace("Use", "New")} : view;
  };
  await assert.rejects(copyCatalog({...apply, skillReviews: preview.skill_reviews}), /changed since review.*files/);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("catalog resumes an ambient agent by its recorded ID and verifies drift without another create", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const read = destination.api.agentJSON.bind(destination.api);
  let writes = 0;
  let state = "offline";
  destination.api.agentJSON = async (method, path, body, opts) => {
    if (method === "POST" && path === "/api/ambient/agents") writes++;
    if (writes && path.startsWith("/api/ambient/agents?q=")) return {items: [{id: "aa-stage", name: "Ambient"}]};
    const view = await read(method, path, body, opts);
    if (path === "/api/ambient/agents/aa-stage") {
      if (state === "offline") throw new Error("read unavailable");
      if (state === "changed") return {...view, id: "other", agent_id: "different-parent", enabled: true,
        policy: {changed: true}, max_tokens_per_run: 123};
    }
    return view;
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", ambientAgents: ["aa-1"], workflowAgentId: "a-stage"};
  const preview = await copyCatalog({...options, dryRun: true});
  const apply = {...options, dryRun: false, confirm: true};
  const stopped = await copyCatalog({...apply, ambientReviews: preview.ambient_reviews});
  assert.equal(stopped.failed_resource.destination_id, "aa-stage");
  assert.equal(stopped.failed_resource.outcome, "unverified");
  const beforeRetry = calls.length;
  state = "changed";
  const changed = await copyCatalog({...apply, resumeFrom: stopped});
  assert.equal(changed.failed_resource.destination_id, "aa-stage");
  assert.deepEqual(changed.failed_resource.differing_fields.sort(), ["agent_id", "enabled", "id", "max_tokens_per_run", "policy"]);
  state = "restored";
  const finished = await copyCatalog({...apply, resumeFrom: changed});
  assert.equal(finished.incomplete, false);
  assert.equal(finished.applied[0].destination_id, "aa-stage");
  assert.equal(writes, 1);
  assert.ok(calls.slice(beforeRetry).every(call => call.method === "GET"));
});

test("conflicting connections in the same selection stop before either registration", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const read = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (method, path, body, opts) => {
    if (path === "/api/mcp-tools/servers/s-other") return {id: "s-other", name: "ERP", endpoint: "https://other.invalid/mcp"};
    if (path.endsWith("/s-other/credential-profiles")) return {items: []};
    return read(method, path, body, opts);
  };
  const options = {source, destination, mcpServers: ["s1", "s-other"]};
  const preview = await copyCatalog({...options, dryRun: true});
  assert.deepEqual(preview.conflicts, ["Selected MCP servers share a destination name: ERP"]);
  await assert.rejects(copyCatalog({...options, mcpServerReviews: preview.mcp_server_reviews, dryRun: false, confirm: true}), /share a destination name/);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("catalog resumes Scenario verification by the saved ID after a lost readback", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  let mode = "lost";
  destination.api.agentJSON = async (...args) => {
    const saved = await request(...args);
    if (args[1] !== "/api/agent-specs/spec-new") return saved;
    if (mode === "lost") throw new Error("connection closed");
    return mode === "edited" ? {...saved, name: "Edited"} : saved;
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", scenarios: ["spec"],
    dryRun: false, confirm: true, scenarioRevisions: {spec: 1}};
  const {scenario_reviews} = await copyCatalog({...options, dryRun: true});
  const interrupted = await copyCatalog({...options, scenarioReviews: scenario_reviews});
  assert.equal(interrupted.failed_resource.destination_id, "spec-new");
  assert.equal(interrupted.failed_resource.outcome, "unverified");
  const before = calls.length;
  Object.assign(destination.cfg, {agentBaseUrl: "https://different.test"});
  await assert.rejects(copyCatalog({...options, resumeFrom: interrupted}), /different platform endpoints/);
  delete destination.cfg.agentBaseUrl;
  const changedReview = {...scenario_reviews.spec, draft: "0".repeat(64)};
  await assert.rejects(copyCatalog({...options, resumeFrom: interrupted, scenarioReviews: {spec: changedReview}}), /receipt copy changed/);
  mode = "edited";
  const changed = await copyCatalog({...options, resumeFrom: interrupted});
  assert.deepEqual(changed.failed_resource.differing_fields, ["name"]);
  mode = "matched";
  const verified = await copyCatalog({...options, resumeFrom: changed});
  assert.equal(verified.incomplete, false);
  assert.deepEqual(verified.applied.map(row => row.destination_id), ["spec-new"]);
  assert.ok(calls.slice(before).every(call => call.method === "GET" && !call.path.includes("?q=")));
});

test("catalog detects same-revision Scenario draft changes before creating an earlier agent", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", agents: ["a1"], scenarios: ["spec"]};
  const preview = await copyCatalog({...options, dryRun: true});
  const read = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => {
    const view = await read(...args);
    return args[1].endsWith("/export") ? {...view, snapshot: {...view.snapshot, description: "Changed"}} : view;
  };
  await assert.rejects(copyCatalog({...options, dryRun: false, confirm: true, agentReviews: preview.agent_reviews,
    scenarioRevisions: preview.scenario_revisions, scenarioReviews: preview.scenario_reviews}), /Scenario copy changed since review.*draft/);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("catalog can recover the reviewed Scenario after losing the create response or batch receipt", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  let saved: Record<string, unknown> | undefined;
  let writes = 0;
  destination.api.agentJSON = async (...args) => {
    const [method, path, body] = args;
    if (method === "POST" && path === "/api/agent-specs") {
      const created = await request(...args);
      const input = body as Record<string, string>;
      saved = {operation_id: input.creation_operation_id, review_digest: input.creation_review_digest, spec_id: created.id};
      writes++;
      throw new Error("response lost");
    }
    if (path.includes("/creation-operations/")) return saved;
    if (path.includes("?q=") && saved) return {items: [{slug: "spec"}]};
    return request(...args);
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", scenarios: ["spec"]};
  const preview = await copyCatalog({...options, dryRun: true});
  const apply = {...options, dryRun: false, confirm: true, scenarioReviews: preview.scenario_reviews,
    scenarioRevisions: preview.scenario_revisions, scenarioCreationIds: preview.scenario_creation_ids};
  const interrupted = await copyCatalog(apply);
  assert.equal(interrupted.failed_resource?.outcome, "unknown");
  assert.equal(interrupted.failed_resource?.creation_operation_id, preview.scenario_creation_ids.spec);
  for (const receive of [interrupted, preview]) {
    const finished = await copyCatalog({...apply, resumeFrom: receive});
    assert.equal(finished.incomplete, false);
    assert.equal(finished.applied[0].destination_id, "spec-new");
  }
  assert.equal(writes, 1);
});

test("re-review refreshes an unattempted Scenario and preserves completed catalog entries", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const options = {source: runtime("prod", calls), destination: runtime("stage", calls), sourceTenantId: "a",
    destinationTenantId: "b", mcpServers: ["s1"], agents: ["a1"], scenarios: ["spec"]};
  const from = options.source.api.agentJSON.bind(options.source.api);
  const to = options.destination.api.agentJSON.bind(options.destination.api);
  let latest = 1;
  let interrupt = true;
  options.source.api.agentJSON = async (...args) => {
    if (args[1] === "/api/agent-specs/spec") return {current_revision: latest};
    const revision = args[1].match(/\/revisions\/(\d+)\/export$/)?.[1];
    return revision ? {snapshot: {slug: "spec", name: "Reviewed " + revision}} : from(...args);
  };
  options.destination.api.agentJSON = async (...args) => {
    if (interrupt && args[0] === "POST" && args[1] === "/api/agents") throw new Error("response lost");
    return to(...args);
  };
  const preview = await copyCatalog({...options, dryRun: true});
  const stopped = await copyCatalog({...options, dryRun: false, confirm: true,
    agentReviews: preview.agent_reviews, mcpServerReviews: preview.mcp_server_reviews,
    scenarioReviews: preview.scenario_reviews, scenarioRevisions: preview.scenario_revisions});
  assert.deepEqual(stopped.unattempted, [{kind: "scenario", id: "spec"}]);
  assert.equal(stopped.applied[0].destination_id, "s2");
  const resume = {...options, scenarios: ["spec"], agents: [], mcpServers: [], resumeFrom: stopped};
  const refresh = {...resume, refreshUnattemptedScenarios: ["spec"]};
  latest = 2;
  await assert.rejects(copyCatalog({...refresh, dryRun: false, confirm: true}), /resume preview/);
  const before = calls.length;
  const renewed = await copyCatalog({...refresh, dryRun: true});
  assert.deepEqual(renewed.scenario_revisions, {spec: 2});
  assert.deepEqual(renewed.applied, stopped.applied);
  assert.deepEqual(renewed.unresolved, stopped.unresolved);
  assert.ok(calls.slice(before).every(call => call.method === "GET"));
  const uncertain = {...stopped, unresolved: [...stopped.unresolved, {kind: "scenario", id: "spec", outcome: "unknown", detail: "lost"}]};
  await assert.rejects(copyCatalog({...refresh, resumeFrom: uncertain, dryRun: true}), /unattempted Scenarios/);
  const finished = await copyCatalog({...resume, resumeFrom: renewed, dryRun: false, confirm: true});
  assert.deepEqual(finished.applied.map(row => row.destination_id), ["s2", "spec-new"]);
  const drafts = calls.filter(call => call.method === "POST" && call.path === "/api/agent-specs");
  assert.deepEqual(drafts.map(call => call.body.name), ["Reviewed 2"]);
});

test("catalog resumes an unknown skill create using the original staging operation", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  let recorded: Record<string, unknown>;
  let creates = 0;
  destination.api.agentJSON = async (...args) => {
    if (args[0] === "POST" && args[1] === "/api/skills") {
      creates++;
      const staged = await request(...args);
      recorded = {operation_id: args[2].creation_operation_id, skill_id: staged.id, created_at: staged.created_at,
        review_digest: args[2].creation_review_digest, scaffold_digest: "a".repeat(64)};
      throw new Error("create response lost");
    }
    if (args[1].startsWith("/api/skills/creation-receipts/")) {
      assert.equal(args[1], "/api/skills/creation-receipts/" + recorded.operation_id);
      return recorded;
    }
    return request(...args);
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", skills: ["skill"], confirm: true};
  const {skill_reviews, skill_creation_ids} = await copyCatalog({...options, dryRun: true});
  const stopped = await copyCatalog({...options, dryRun: false, skillReviews: skill_reviews, skillCreationIds: skill_creation_ids});
  assert.equal(stopped.failed_resource.outcome, "unknown");
  assert.equal(stopped.failed_resource.creation_operation_id, recorded.operation_id);
  assert.equal(recorded.operation_id, skill_creation_ids.skill);
  const finished = await copyCatalog({...options, dryRun: false, resumeFrom: stopped});
  assert.equal(finished.incomplete, false);
  assert.equal(finished.applied[0].destination_id, "skill");
  assert.equal(creates, 1);
});

test("destination-only catalog recovery records matching drafts and keeps other entries outstanding", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const originalRead = destination.api.agentJSON.bind(destination.api);
  let draft: Record<string, unknown>;
  const saved = new Map<string, unknown>();
  destination.api.agentJSON = async (...args) => {
    const [method, path, body] = args;
    if (method === "POST" && path === "/api/agent-specs") {
      draft = body as Record<string, unknown>;
      saved.set(String(draft.creation_operation_id), {
        operation_id: draft.creation_operation_id, spec_id: "spec-new", review_digest: draft.creation_review_digest,
      });
      throw new Error("create response lost");
    }
    if (path.includes("/creation-operations/")) return saved.get(path.split("/").at(-1)!);
    if (path === "/api/agent-specs/spec-new") return {...draft, id: "spec-new", version: 1};
    return originalRead(...args);
  };
  const options = {source, destination, sourceTenantId: "a", destinationTenantId: "b", scenarios: ["spec"]};
  const preview = await copyCatalog({...options, dryRun: true});
  const interrupted = await copyCatalog({...options, dryRun: false, confirm: true, scenarioRevisions: preview.scenario_revisions,
    scenarioReviews: preview.scenario_reviews, scenarioCreationIds: preview.scenario_creation_ids});
  assert.equal(interrupted.failed_resource?.outcome, "unknown");
  source.api.agentJSON = async () => { throw new Error("source offline"); };
  const pending = [{kind: "scenario", id: "unattempted"}];
  const receipt = {...interrupted, unattempted: pending};
  const recovered = await reconcileCatalogScenarios(receipt, destination, "b", ["spec"]);
  assert.deepEqual(recovered.verified, [{kind: "scenario", id: "spec", destination_id: "spec-new"}]);
  assert.deepEqual(recovered.resume_from.unresolved, []);
  assert.equal(recovered.resume_from.failed_resource, undefined);
  assert.deepEqual(recovered.resume_from.unattempted, pending);
  assert.equal(recovered.incomplete, true);
  const changed = {...draft!, name: "Edited after creation"};
  draft = changed;
  const stillHeld = await reconcileCatalogScenarios(receipt, destination, "b", ["spec"]);
  assert.equal(stillHeld.checks[0].draft_state, "changed");
  assert.deepEqual(stillHeld.resume_from.unresolved, receipt.unresolved);
  await assert.rejects(reconcileCatalogScenarios(receipt, destination, "another tenant", ["spec"]), /original destination/);
});
