import assert from "node:assert/strict";
import test from "node:test";
import { access, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Ctx } from "./ctx.js";
import { PlanExecutionStore } from "../lib/planExecution.js";
import { registerPlanTools } from "./registerPlan.js";

const endpoints = {apiBaseUrl: "https://fixture.test", agentBaseUrl: "https://fixture.test/agent-service"};
const platform_origin = endpoints.apiBaseUrl + "|" + endpoints.agentBaseUrl;

type RegisteredTool = { handler: (args: Record<string, unknown>) => Promise<{ isError?: boolean; structuredContent?: Record<string, unknown> }> };

test("plan resume refreshes the version and follows current readiness through verification recovery", async () => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-plan-resume-"));
  try {
    const scope = { platform_origin, profile_id: "p1", tenant_id: "t1" };
    const plans = new PlanExecutionStore(home);
    await plans.save({
      slug: "scenario-plan",
      spec_id: "spec-1",
      spec_version: 1,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      steps: [{ id: "create-agent", tool: "yaaif_agent_create", status: "pending" }],
    }, scope);
    const tools = new Map<string, RegisteredTool>();
    const server = {
      registerTool(name: string, _definition: unknown, handler: RegisteredTool["handler"]) {
        tools.set(name, { handler });
      },
    } as unknown as McpServer;
    let readiness: { version: number; blockers?: Array<{ code: string; requirement_key?: string }> } = {
      version: 2, blockers: [{ code: "sync_conflicts" }],
    };
    const reads: string[] = [];
    const ctx = {
      plans, cfg: { ...endpoints, activeProfileId: scope.profile_id }, auth: { session: async () => scope },
      api: {
        agentJSON: async (_method: string, path: string) => {
          reads.push(path);
          if (path.endsWith("/readiness")) return readiness;
          if (path.endsWith("/evidence")) return { items: [
            { requirement_key: "R1", result: "failed" }, { requirement_key: "R1", result: "passed" },
          ] };
          throw new Error(`unexpected request: ${path}`);
        },
      },
    } as unknown as Ctx;
    registerPlanTools(server, ctx);

    const resume = tools.get("yaaif_plan_execution_resume");
    assert.ok(resume);
    const result = await resume.handler({ slug: "scenario-plan" });
    assert.equal(result.isError, true);
    assert.equal((result.structuredContent?.safety_halt as { code?: string }).code, "sync_conflicts");
    assert.equal((await plans.get("scenario-plan", scope))?.spec_version, 2);

    readiness = { version: 3, blockers: [{ code: "verification_failed", requirement_key: "R1" }] };
    const failed = await resume.handler({ slug: "scenario-plan" });
    assert.equal(failed.isError, true);
    assert.equal((failed.structuredContent?.safety_halt as { code: string }).code, "verification_failed");
    assert.match(String(failed.structuredContent?.error), /R1/);

    readiness = { version: 4, blockers: [] };
    const recovered = await resume.handler({ slug: "scenario-plan" });
    assert.equal(recovered.isError, undefined);
    assert.equal((recovered.structuredContent?.resume as { next_step: { id: string } }).next_step.id, "create-agent");
    assert.equal((await plans.get("scenario-plan", scope))?.spec_version, 4);

    readiness = { version: 5 };
    assert.equal((await resume.handler({ slug: "scenario-plan" })).isError, true);
    assert.equal((await plans.get("scenario-plan", scope))?.spec_version, 4);
    assert.deepEqual(reads, Array(4).fill("/api/agent-specs/spec-1/readiness"));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("verification and dry-run distinguish exact, absent and unresolved catalog references", async () => {
  const tools = new Map<string, RegisteredTool>();
  const server = { registerTool(name: string, _schema: unknown, handler: RegisteredTool["handler"]) {
    tools.set(name, { handler });
  } } as unknown as McpServer;
  const reads: string[] = [];
  registerPlanTools(server, {
    auth: { accessToken: async () => ({ session: { subject: "subject", tenant_id: "tenant" } }) },
    cfg: { client: { id: "opencode" } }, telemetry: { increment: async () => {} },
    api: { agentJSON: async (_method: string, path: string) => {
      const url = new URL(path, "https://fixture.invalid");
      reads.push(url.pathname);
      if (url.pathname === "/api/skills") {
        if (url.searchParams.has("offset")) throw new Error("catalog unavailable");
        return { items: [{ id: "domain/triage", name: "Triage skill" }], pagination: { has_more: true, next_offset: 1 } };
      }
      if (url.pathname === "/api/agents") {
        if (url.searchParams.has("offset")) return { items: [{ id: "id-2", name: "Found later" }], pagination: { has_more: false } };
        return { items: [{ id: "1", name: "reports-archive" }], pagination: { has_more: true, next_offset: 1 } };
      }
      if (url.pathname === "/api/local-tools") return url.searchParams.has("offset")
        ? { names: ["local2"], total: 2 } : { names: ["local1"], total: 2 };
      if (url.pathname === "/api/ambient/agents") return { items: [], pagination: { has_more: true, next_offset: 0 } };
      if (url.pathname === "/api/ambient/workflows") return { items: [{ id: "wf-1" }] };
      return { items: [] };
    } },
  } as unknown as Ctx);
  const expected = { agent_names: ["reports", "FOUND LATER"], skill_ids: ["domain/triage", "triage"],
    local_tool_names: ["local2"], ambient_agent_names: ["a1"], workflow_names: ["wf-1"] };
  for (const name of ["yaaif_plan_verify", "yaaif_plan_dry_run"]) {
    const result = await tools.get(name)!.handler(name.endsWith("verify") ? { ...expected, q: "elsewhere" } : { actions: [], expected });
    const value = (name.endsWith("verify") ? result.structuredContent : result.structuredContent?.precheck) as Record<string, unknown>;
    assert.equal(value.ok, false);
    assert.deepEqual(value.found, { agent_names: ["FOUND LATER"], skill_ids: ["domain/triage"], local_tool_names: ["local2"], workflow_names: ["wf-1"] });
    assert.deepEqual(value.missing, { agent_names: ["reports"] });
    assert.deepEqual(value.unknown, { skill_ids: ["triage"], ambient_agent_names: ["a1"] });
  }
  assert.ok(reads.includes("/api/ambient/workflows"));
});

test("plan tools isolate identical slugs across profile and tenant switches and migrate labeled legacy plans", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-plan-scopes-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plans = new PlanExecutionStore(home);
  await mkdir(plans.dir, { recursive: true });
  const legacy = { slug: "demo", profile_id: "p1", tenant_id: "t1", created_at: "old", updated_at: "old",
    steps: [{ id: "legacy", tool: "yaaif_agent_get", status: "pending" }] };
  const legacyPath = join(plans.dir, "demo.json");
  await writeFile(legacyPath, JSON.stringify(legacy));
  const tools = new Map<string, RegisteredTool>();
  const server = { registerTool(name: string, _schema: unknown, handler: RegisteredTool["handler"]) {
    tools.set(name, { handler });
  } } as unknown as McpServer;
  const cfg = { ...endpoints, activeProfileId: "p2" };
  let tenant_id = "t1";
  registerPlanTools(server, { cfg, plans, auth: { session: async () => ({ tenant_id }) } } as unknown as Ctx);
  const call = (action: string, args = {} as Record<string, unknown>) => tools.get("yaaif_plan_execution_" + action)!.handler({ slug: "demo", ...args });
  assert.deepEqual((await call("list")).structuredContent?.items, []);
  assert.equal((await call("resume")).isError, true);
  assert.equal((await call("update_step", { step_id: "legacy", status: "done" })).isError, true);
  await call("save", { steps: [{ id: "p2", tool: "yaaif_agent_get" }] });
  cfg.activeProfileId = "p1";
  tenant_id = "t2";
  assert.equal((await call("get")).isError, true);
  await call("save", { steps: [{ id: "t2", tool: "yaaif_agent_get" }] });
  tenant_id = "t1";
  assert.equal(((await call("list")).structuredContent?.legacy_items as unknown[]).length, 1);
  assert.equal((await call("resume")).isError, true);
  const review = (await call("get")).structuredContent!;
  assert.equal(review.requires_origin_review, true);
  const adoption = {reviewed_scope: review.reviewed_scope, expected_revision: review.expected_revision};
  cfg.agentBaseUrl += "/repointed";
  assert.equal((await call("adopt", adoption)).isError, true);
  cfg.agentBaseUrl = endpoints.agentBaseUrl;
  assert.equal((await call("adopt", {...adoption, expected_revision: 99})).isError, true);
  assert.equal((await call("adopt", {reviewed_scope: review.reviewed_scope, expected_revision: review.expected_revision})).isError, undefined);
  assert.equal((await call("update_step", { step_id: "legacy", status: "done" })).isError, undefined);
  assert.equal(((await call("resume")).structuredContent?.resume as { complete: boolean }).complete, true);
  await assert.rejects(access(legacyPath), { code: "ENOENT" });
  cfg.activeProfileId = "p2";
  assert.equal(((await call("resume")).structuredContent?.resume as { next_step: { id: string } }).next_step.id, "p2");
});

test("simultaneous checklist updates and an in-flight resume preserve every completed step", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-plan-concurrent-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const scope = { platform_origin, profile_id: "profile", tenant_id: "tenant" };
  const slug = "weekly";
  const plans = new PlanExecutionStore(home);
  const ids = ["a", "b", "c", "d"];
  await plans.save({ slug, spec_id: "spec", spec_version: 1, updated_at: "", created_at: "",
    steps: ids.map(id => ({ id, tool: "yaaif_agent_get", status: "pending" })) }, scope);
  const signal = Promise.withResolvers<void>();
  const response = Promise.withResolvers<{ version: number; blockers: unknown[] }>();
  function toolsFor(store: PlanExecutionStore) {
    const tools = new Map<string, RegisteredTool>();
    const server = { registerTool(name: string, _schema: unknown, handler: RegisteredTool["handler"]) {
      tools.set(name, { handler });
    } } as unknown as McpServer;
    registerPlanTools(server, { plans: store, cfg: { ...endpoints, activeProfileId: scope.profile_id }, auth: { session: async () => scope },
      api: { agentJSON: async () => { signal.resolve(); return response.promise; } } } as unknown as Ctx);
    return tools;
  }
  const resuming = toolsFor(plans).get("yaaif_plan_execution_resume")!.handler({ slug });
  await signal.promise;
  try {
    const results = await Promise.all(ids.map(id =>
      toolsFor(new PlanExecutionStore(home)).get("yaaif_plan_execution_update_step")!.handler({
        slug, step_id: id, status: "done", result_ids: { [id]: id },
      })));
    for (const result of results) assert.notEqual(result.isError, true);
  } finally {
    response.resolve({ version: 2, blockers: [] });
  }
  const resumed = await resuming;
  assert.notEqual(resumed.isError, true);
  assert.equal((resumed.structuredContent?.resume as { complete: boolean }).complete, true);
  const saved = await plans.get(slug, scope);
  assert.equal(saved?.spec_version, 2);
  assert.deepEqual(saved?.steps.map(step => [step.status, step.result_ids]), ids.map(id => ["done", { [id]: id }]));
});

test("replaying a saved plan preserves progress and replacement requires its current revision", async t => {
  const home = await mkdtemp(join(tmpdir(), "plan-save-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plans = new PlanExecutionStore(home);
  const tools = new Map<string, RegisteredTool["handler"]>();
  const server = { registerTool(name: string, _schema: unknown, handler: RegisteredTool["handler"]) {
    tools.set(name, handler);
  } } as unknown as McpServer;
  registerPlanTools(server, { plans, cfg: endpoints, auth: { session: async () => ({}) } } as unknown as Ctx);
  const original = { slug: "demo", steps: [{ id: "create", tool: "yaaif_agent_create" }] };
  const save = (args: Record<string, unknown>) => tools.get("yaaif_plan_execution_save")!(args);
  const initial = await save(original);
  const first = initial.structuredContent!.execution as { revision: number };
  await tools.get("yaaif_plan_execution_update_step")!({ slug: "demo", step_id: "create", status: "done", result_ids: { agent: "created" } });
  const replay = (await save(original)).structuredContent!.execution as { revision: number; steps: object[] };
  assert.ok(replay.revision > first.revision);
  assert.deepEqual((await save(original)).structuredContent!.execution, replay);
  assert.equal((replay.steps[0] as {status: string}).status, "done");
  assert.deepEqual((replay.steps[0] as {result_ids: object}).result_ids, { agent: "created" });
  const replacement = { ...original, steps: [{ id: "inspect", tool: "yaaif_agent_get" }] };
  assert.equal((await save(replacement)).isError, true);
  assert.equal((await save({ ...replacement, expected_revision: first.revision })).isError, true);
  const results = await Promise.all([save({ ...replacement, expected_revision: replay.revision }), save({ ...original, expected_revision: replay.revision })]);
  assert.equal(results.filter(result => !result.isError).length, 1);
});

test("a legacy checklist gets a usable revision before its first replacement", async t => {
  const home = await mkdtemp(join(tmpdir(), "legacy-plan-revision-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new PlanExecutionStore(home);
  const scope = { profile_id: "review", tenant_id: "tenant" };
  const legacy = { ...scope, slug: "legacy", created_at: "original", updated_at: "original", steps: [
    { id: "write", tool: "yaaif_agent_create", status: "done" as const, result_ids: { agent: "kept" } },
  ] };
  await mkdir(store.dir, { recursive: true });
  await writeFile(join(store.dir, "legacy.json"), JSON.stringify(legacy));
  const migrated = await store.get("legacy", scope);
  assert.equal(migrated?.revision, 0);
  const replay = await store.save({ ...legacy, steps: [{ id: "write", tool: "yaaif_agent_create", status: "pending" }] }, scope);
  assert.equal(replay.revision, 0);
  assert.deepEqual(replay.steps, legacy.steps);
  const edited = { ...legacy, steps: [{ id: "read", tool: "yaaif_whoami", status: "pending" as const }] };
  assert.equal((await store.save(edited, scope, 0)).revision, 1);
  await assert.rejects(store.save(legacy, scope, 0), /revision changed/);
  assert.deepEqual((await store.get("legacy", scope))?.steps, edited.steps);
});

test("late step receipts cannot mutate a replacement or overwrite another receipt", async t => {
  const home = await mkdtemp(join(tmpdir(), "stale-step-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const tools = new Map<string, RegisteredTool["handler"]>();
  const server = { registerTool(name: string, _schema: unknown, handler: RegisteredTool["handler"]) {
    tools.set(name, handler);
  } } as unknown as McpServer;
  registerPlanTools(server, { plans: new PlanExecutionStore(home), cfg: endpoints, auth: { session: async () => ({}) } } as unknown as Ctx);
  const call = (action: string, args: Record<string, unknown>) => tools.get("yaaif_plan_execution_" + action)!({ slug: "demo", ...args });
  const steps = ["a", "b"].map(id => ({ id, tool: "yaaif_agent_get" }));
  const initial = await call("save", { steps });
  const saved = initial.structuredContent!.execution as { revision: number };
  const tokens = (result: typeof initial) => (result.structuredContent!.resume as { remaining: { expected_step_revision: number }[] })
    .remaining.map(step => step.expected_step_revision);
  const [old] = tokens(initial);
  const replacement = await call("save", { steps, expected_revision: saved.revision });
  const [a, b] = tokens(replacement);
  const before = (await call("get", {})).structuredContent!.execution;
  const update = (step_id: string, expected_step_revision?: number) =>
    call("update_step", { step_id, expected_step_revision, status: "done", result_ids: { created: step_id } });
  assert.equal((await update("a", old)).isError, true);
  assert.equal((await update("a")).isError, true);
  assert.deepEqual((await call("get", {})).structuredContent!.execution, before);
  const results = await Promise.all([update("a", a), update("b", b)]);
  assert.ok(results.every(result => !result.isError));
  assert.equal((await update("a", a)).isError, true);
});

test("only one runner claims a step and an abandoned claim requires reconciliation", async t => {
  const home = await mkdtemp(join(tmpdir(), "plan-claim-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  function runner() {
    const handlers = new Map<string, RegisteredTool["handler"]>();
    const server = { registerTool(name: string, _schema: unknown, handler: RegisteredTool["handler"]) {
      handlers.set(name, handler);
    } } as unknown as McpServer;
    registerPlanTools(server, { plans: new PlanExecutionStore(home), cfg: endpoints, auth: { session: async () => ({}) } } as unknown as Ctx);
    return (action: string, args: Record<string, unknown> = {}) => handlers.get("yaaif_plan_execution_" + action)!({ slug: "demo", ...args });
  }
  const first = runner(), second = runner();
  const steps = [{ id: "create", tool: "yaaif_agent_create" }, { id: "inspect", tool: "yaaif_agent_get" }];
  await first("save", { steps });
  const input = { step_id: "create", expected_step_revision: 0 };
  const later = { step_id: "inspect", expected_step_revision: 0 };
  assert.equal((await second("claim_step", later)).isError, true);
  const claims = await Promise.all([first("claim_step", input), second("claim_step", input), second("claim_step", later)]);
  assert.equal(claims.filter(c => !c.isError).length, 1);
  const { claim_token, expected_step_revision } = claims.find(c => !c.isError)!.structuredContent!;
  const poll = await runner()("resume");
  const resume = poll.structuredContent!.resume as { complete: boolean; next_step: unknown; in_flight: Array<{step_id: string}> };
  assert.equal(resume.complete, false);
  assert.equal(resume.next_step, null);
  assert.equal((await second("claim_step", later)).isError, true);
  assert.equal(resume.in_flight[0].step_id, "create");
  assert.ok(!JSON.stringify(poll).includes(String(claim_token)));
  const update = { step_id: "create", expected_step_revision, status: "done" };
  assert.equal((await second("update_step", update)).isError, true);
  assert.equal((await second("save", { steps, expected_revision: expected_step_revision })).isError, true);
  assert.equal((await first("update_step", { ...update, claim_token, status: "pending" })).isError, true);
  const released = await second("update_step", { ...update, status: "pending", reconciliation_note: "The downstream job was cancelled before dispatch." });
  assert.notEqual(released.isError, true);
  assert.equal((await first("update_step", { ...update, claim_token })).isError, true);
  const reopened = (released.structuredContent!.resume as { next_step: { expected_step_revision: number } }).next_step;
  const claimed = await first("claim_step", { ...input, expected_step_revision: reopened.expected_step_revision });
  const receipt = await first("update_step", { ...update, ...claimed.structuredContent, status: "done" });
  assert.notEqual(receipt.isError, true);
  assert.equal((receipt.structuredContent!.resume as {next_step:{id:string}}).next_step.id, "inspect");
  assert.notEqual((await second("claim_step", later)).isError, true);
});

test("linked claims check live readiness and the caller's reviewed version before changing the checkpoint", async t => {
  const home = await mkdtemp(join(tmpdir(), "linked-claim-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const plans = new PlanExecutionStore(home);
  const scope = { platform_origin, profile_id: "p", tenant_id: "t" };
  const handlers = new Map<string, RegisteredTool["handler"]>();
  const server = { registerTool(name: string, _schema: unknown, handler: RegisteredTool["handler"]) {
    handlers.set(name, handler);
  } } as unknown as McpServer;
  let readiness: unknown = { version: 1, blockers: [] };
  let lookup: (() => Promise<unknown>) | undefined;
  registerPlanTools(server, { plans, cfg: { ...endpoints, activeProfileId: "p" }, auth: { session: async () => scope },
    api: { agentJSON: async (method: string, path: string, _body: unknown, opts: { expectedContext: { tenant: string } }) => {
      assert.equal(method, "GET");
      assert.equal(path, "/api/agent-specs/spec/readiness");
      assert.equal(opts.expectedContext.tenant, "t");
      return lookup ? lookup() : readiness;
    } },
  } as unknown as Ctx);
  const call = (action: string, args = {}) => handlers.get("yaaif_plan_execution_" + action)!({ slug: "s", ...args });
  const steps = [{ id: "create", tool: "yaaif_agent_create" }];
  await call("save", { steps, spec_id: "spec", spec_version: 1 });
  const resume = await call("resume");
  const { expected_step_revision, expected_spec_version } = (resume.structuredContent!.resume as {
    next_step: { expected_step_revision: number; expected_spec_version: number }
  }).next_step;
  assert.equal(expected_spec_version, 1);
  const step = { step_id: "create", expected_step_revision };
  const reviewed = { ...step, expected_spec_version };
  const before = await plans.get("s", scope);
  assert.equal((await call("claim_step", step)).isError, true);
  for (const code of ["sync_conflicts", "verification_failed"]) {
    readiness = { version: 1, blockers: [{ code }] };
    const result = await call("claim_step", reviewed);
    assert.equal(result.isError, true);
    assert.deepEqual((result.structuredContent!.safety_halt as { code: string }).code, code);
    assert.equal(result.structuredContent!.claim_token, undefined);
  }
  lookup = async () => { throw new Error("readiness unavailable"); };
  assert.equal((await call("claim_step", reviewed)).isError, true);
  lookup = undefined;
  readiness = { version: 2, blockers: [] };
  assert.equal((await call("claim_step", reviewed)).isError, true);
  assert.deepEqual(await plans.get("s", scope), before);
  await call("resume");
  assert.equal((await call("claim_step", reviewed)).isError, true);
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<unknown>();
  lookup = () => { started.resolve(); return response.promise; };
  const pending = call("claim_step", { ...step, expected_spec_version: 2 });
  await started.promise;
  lookup = undefined;
  readiness = { version: 3, blockers: [] };
  await call("resume");
  response.resolve({ version: 2, blockers: [] });
  assert.equal((await pending).isError, true);
  assert.equal((await plans.get("s", scope))!.steps[0].status, "pending");
  const claimed = await call("claim_step", { ...step, expected_spec_version: 3 });
  assert.ok(claimed.structuredContent!.claim_token);
});

test("plan verification keeps catalog findings and distinguishes stale and unavailable Scenario coverage", async () => {
  const tools = new Map<string, RegisteredTool>();
  const server = { registerTool(name, _schema, handler) { tools.set(name, { handler }); } } as unknown as McpServer;
  const metrics: string[] = [];
  let coverage: unknown;
  registerPlanTools(server, { cfg: endpoints, auth: { accessToken: async () => ({ session: { subject: "s", tenant_id: "t" } }) },
    telemetry: { increment: (name: string) => metrics.push(name) },
    api: { agentJSON: async (_method, path, _body, request) => {
      assert.equal(request.expectedContext.tenant, "t");
      if (path.endsWith("/coverage")) {
        if (coverage instanceof Error) throw coverage;
        return coverage;
      }
      return { items: [{ id: "agent" }] };
    } },
  } as unknown as Ctx);
  const verify = tools.get("yaaif_plan_verify")!.handler;
  const base = { spec_id: "id", slug: "demo", slot_count: 0 };
  for (const [response, status] of [[{ ...base, version: 2 }, "passed"], [{ ...base, version: 3 }, "stale"],
    [base, "incomplete"], [new Error("coverage unavailable"), "incomplete"]] as const) {
    coverage = response;
    const result = await verify({ spec_id: "demo", spec_version: 2, agent_names: ["agent"] });
    assert.equal(result.structuredContent?.status, status);
    assert.equal(result.structuredContent?.ok, status === "passed");
    assert.deepEqual(result.structuredContent?.found, { agent_names: ["agent"] });
    assert.equal(metrics.at(-1), status === "passed" ? "plan_verify_ok" : "plan_verify_fail");
    if (status === "stale") assert.equal(result.structuredContent?.observed_version, 3);
  }
  assert.equal((await verify({ spec_version: 2 })).isError, true);
});

test("checkpoint files and resume receipts omit credential values for new and legacy plans", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-deferred-inputs-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const scope = {platform_origin, profile_id: "p", tenant_id: "tenant"};
  const plans = new PlanExecutionStore(home);
  const literal = "fixture-private-value";
  const steps = [
    {id: "cred", tool: "YAA_F_yaaif_credentials", status: "pending" as const,
      arguments: {action: "create", arguments: {values: {custom: literal}, kind: "basic"}},
      result_ids: {credential_id: "c", plaintext_key: literal}, error: literal},
    {id: "deploy", tool: "yaaif_mcp_deployment_update", status: "pending" as const,
      note: "Error using ymp-fixture0001234",
      arguments: {env: {SERVICE_PASSWORD: literal, REGION: "east", CUSTOM: "Bearer fixture0001234"}, secret_env: [{env_name: "PASSWORD", credential_id: "c", credential_key: "pwd"}]}},
  ];
  const tools = new Map<string, RegisteredTool>();
  const server = {registerTool(name, _cfg, handler) { tools.set(name, {handler}); }} as unknown as McpServer;
  registerPlanTools(server, {plans, cfg: {...endpoints, activeProfileId: "p"}, auth: {session: async () => scope}} as Ctx);
  const call = (action, args) => tools.get("yaaif_plan_execution_" + action)!.handler(args);
  const saved = await call("save", {slug: "current", steps});
  assert.notEqual(saved.isError, true);
  assert.doesNotMatch(JSON.stringify(saved), /fixture-private-value/);
  const replay = await call("save", {slug: "current", steps});
  assert.equal(replay.structuredContent?.execution.revision, 1);
  const legacy = {profile_id: scope.profile_id, tenant_id: scope.tenant_id, slug: "legacy", steps, updated_at: "old", created_at: "old", revision: 7};
  await writeFile(join(plans.dir, "legacy.json"), JSON.stringify(legacy));
  const review = (await call("get", {slug: "legacy"})).structuredContent!;
  assert.doesNotMatch(JSON.stringify(review), /fixture-private-value/);
  await call("adopt", {slug: "legacy", reviewed_scope: review.reviewed_scope, expected_revision: review.expected_revision});
  for (const slug of ["legacy", "current"]) {
    for (const action of ["list", "get", "resume"]) {
      const result = await call(action, {slug});
      assert.notEqual(result.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /fixture-private-value/);
    }
    const plan = await plans.get(slug, scope);
    assert.equal(plan?.revision, slug === "legacy" ? 7 : 1);
    assert.deepEqual(plan?.steps[0].required_inputs, ["arguments.arguments.values"]);
    assert.deepEqual(plan?.steps[0].result_ids, {credential_id: "c"});
    assert.deepEqual(plan?.steps[1].arguments, {env: {REGION: "east"}, secret_env: steps[1].arguments.secret_env});
  }
  const files = (await readdir(plans.dir, {recursive: true})).filter(name => name.endsWith(".json"));
  assert.equal(files.length, 2);
  for (const file of files) assert.doesNotMatch(await readFile(join(plans.dir, file), "utf8"), /fixture-private-value|fixture0001234/);
});

test("unknown plan writes survive a restart and require evidence before another claim", async t => {
  const home = await mkdtemp(join(tmpdir(), "plan-reconciliation-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const runner = () => {
    const handlers = new Map<string, RegisteredTool["handler"]>();
    const server = {registerTool(name: string, _schema: unknown, handler: RegisteredTool["handler"]) {
      handlers.set(name, handler);
    }} as unknown as McpServer;
    registerPlanTools(server, {plans: new PlanExecutionStore(home), cfg: endpoints, auth: {session: async () => ({})}} as unknown as Ctx);
    return (action: string, args = {}) => handlers.get("yaaif_plan_execution_" + action)!({slug: "demo", ...args});
  };
  const first = runner();
  const steps = [{id: "write", tool: "yaaif_user_create"}, {id: "later", tool: "yaaif_user_get"}];
  await first("save", {steps});
  const claim = await first("claim_step", {step_id: "write", expected_step_revision: 0});
  const marked = await first("update_step", {...claim.structuredContent, status: "failed", error: "Response lost"});
  assert.equal(marked.structuredContent?.execution?.steps[0].status, "reconciliation_required");
  const second = runner();
  const resumed = (await second("resume")).structuredContent!.resume;
  assert.equal(resumed.complete, false);
  assert.equal(resumed.next_step, null);
  const [held] = resumed.reconciliation_required;
  assert.equal(held.step_id, "write");
  assert.equal((await second("claim_step", held)).isError, true);
  assert.equal((await second("claim_step", {step_id: "later", expected_step_revision: 0})).isError, true);
  assert.equal((await second("save", {steps, expected_revision: held.expected_step_revision})).isError, true);
  assert.equal((await second("update_step", {...held, status: "pending"})).isError, true);
  const verified = await second("update_step", {...held, status: "done", reconciliation_note: "Found the account in the reviewed tenant.", result_ids: {user_id: "created"}});
  assert.equal(verified.structuredContent?.resume.next_step.id, "later");
  assert.equal(verified.structuredContent?.resume.collected_ids.user_id, "created");
});
