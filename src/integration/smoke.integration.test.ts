/** Live smoke checks use the active Cursor profile and its selected tenant. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ApiHttpError } from "../client/http.js";
import { probeOpsValidation } from "../lib/opsValidation.js";
import { clientDescriptor } from "../config.js";
import { createRuntime, type Runtime } from "../runtime.js";
import { ambientReview } from "../lib/ambientCopyReview.js";
import { draftProjection } from "../lib/scenarioCopy.js";
import { pinnedRequestOptions, reviewedScope } from "../tools/ctx.js";
import { clientToolCall } from "../tools/opencodeRouters.js";
import { registerAllTools } from "../tools/register.js";

const skip = process.env.YAAIF_INTEGRATION !== "1" &&
  "Set YAAIF_INTEGRATION=1 with an authenticated Cursor profile to run";
const recoverySkip = skip || (process.env.YAAIF_KIAC_RECOVERY_INTEGRATION !== "1" &&
  "Set YAAIF_KIAC_RECOVERY_INTEGRATION=1 when the target release must expose the recovery endpoints");
let runtime: Runtime;
let router: Client | undefined;
let server: McpServer | undefined;

before(async () => {
  if (skip) return;
  runtime = await createRuntime(clientDescriptor("cursor"));
  if (recoverySkip) return;
  server = new McpServer({name: "authenticated-recovery-checks", version: "1"});
  registerAllTools(server, {...runtime, cfg: {...runtime.cfg, client: clientDescriptor("opencode")}});
  router = new Client({name: "authenticated-recovery-checks", version: "1"});
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(remote), router.connect(local)]);
});

after(async () => {
  await Promise.allSettled([router?.close(), server?.close()]);
  await runtime?.auth.stopDevicePolling();
});

test("integration Scenario creation receipt lookup through the gateway and OpenCode router", {skip: recoverySkip}, async t => {
  const request = await pinnedRequestOptions(runtime);
  const scope = reviewedScope(request.expectedContext);
  const operation = randomUUID();
  const slug = "probe-" + operation;
  const draft = {slug, name: "Recovery smoke test", description: "", status: "draft", source: "server_copy",
    segments: [{segment_key: "identity", title: "Identity & scope", sort_order: 1, status: "draft", body_md: "Recovery fixture", payload: {}}],
    requirements: [], slots: []};
  const review = {...ambientReview({source: operation, draft, destination: [scope.profile, runtime.cfg.apiBaseUrl, runtime.cfg.agentBaseUrl, scope.tenant, slug]}),
    draft_projection: draftProjection(draft)};
  const check = clientToolCall("opencode", "yaaif_scenario_copy", {
    source_profile_id: "unavailable-smoke-source", destination_profile_id: scope.profile, destination_slug: slug,
    spec_id: operation, revision: 1, expected_review: review, recover_creation_id: operation, expected_scope: scope, dry_run: true,
  });
  const missing = await router!.callTool(check);
  assert.equal(missing.isError, true);
  assert.equal(missing.structuredContent?.outcome, "unknown");
  assert.match(JSON.stringify(missing.content), /No Scenario creation receipt/);
  const receiptPath = `/api/agent-specs/creation-operations/${operation}`;
  const lookup = () => runtime.api.agentJSON<{spec_id: string}>("GET", receiptPath, undefined, request);
  t.after(async () => {
    const receipt = await lookup().catch(error => {
      if (!(error instanceof ApiHttpError && error.status === 404)) throw error;
    });
    if (receipt) {
      await runtime.api.agentJSON("DELETE", `/api/agent-specs/${receipt.spec_id}?expected_version=1`, undefined, request);
      const deleted = await router!.callTool(check);
      assert.equal(deleted.structuredContent?.draft_state, "missing");
    }
  });
  // Discard the write response. Both recovery clients identify the draft by the receipt.
  await runtime.api.agentJSON("POST", "/api/agent-specs", {
    ...draft, creation_operation_id: operation, creation_review_digest: ambientReview({review}).review,
  }, {...request, retryStaleSocket: false});
  const result = await router!.callTool(check);
  assert.notEqual(result.isError, true, JSON.stringify(result.content));
  const receipt = await lookup();
  assert.equal(result.structuredContent?.destination_id, receipt.spec_id);
  assert.equal(result.structuredContent?.draft_state, "matching");
  assert.equal(result.structuredContent?.draft_verified, true);
});

test("integration deployment attempt status and validation through the gateway and OpenCode router", {skip: recoverySkip, timeout: 165_000}, async t => {
  const request = await pinnedRequestOptions(runtime);
  const missing = randomUUID();
  const invalid = "invalid-probe-id";
  const verbs = [
    ...["deploy", "redeploy", "register"].map(action =>
      runtime.api.apiJSON("POST", `/api/mcp-deployments/${missing}/${action}`,
        {operation_id: invalid}, {...request, retryStaleSocket: false}).then(() => undefined, error => error)),
    runtime.api.apiJSON("GET", `/api/mcp-deployments/${missing}?operation_id=${invalid}`, undefined, request)
      .then(() => undefined, error => error),
  ];
  for (const response of await Promise.all(verbs)) {
    assert.ok(response instanceof ApiHttpError && response.status === 400 && /canonical UUID/i.test(String(response)), String(response));
  }
  const image = process.env.YAAIF_KIAC_RECOVERY_IMAGE;
  assert.ok(image, "Set YAAIF_KIAC_RECOVERY_IMAGE to a disposable HTTP MCP fixture image");
  const port = Number(process.env.YAAIF_KIAC_RECOVERY_PORT ?? "8095");
  const draftOperation = randomUUID();
  const definition = {
    name: "recovery-probe-" + draftOperation, image, container_port: port, auto_register: false,
    auto_import_tools: false, transport_type: "STREAMABLE_HTTP", operation_id: draftOperation,
  };
  const prefix = "/api/mcp-deployments";
  const postDraft = (payload: typeof definition) => runtime.api.apiJSON<{id: string}>(
    "POST", prefix, payload, {...request, retryStaleSocket: false});
  const recoverDraft = clientToolCall("opencode", "yaaif_mcp_deployment_create_status", {
    operation_id: draftOperation, expected_scope: reviewedScope(request.expectedContext),
  });
  let cleanupID: string | undefined;
  t.after(async () => {
    if (!cleanupID) {
      const result = await router!.callTool(recoverDraft);
      if (result.isError && result.structuredContent?.receipt_state === "not_recorded") return;
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      assert.equal(typeof result.structuredContent?.deployment_id, "string");
      cleanupID = result.structuredContent?.deployment_id as string;
    }
    await runtime.api.apiJSON("DELETE", `${prefix}/${cleanupID}?cascade_agent=false`, undefined, request);
    const retired = await router!.callTool(recoverDraft);
    assert.notEqual(retired.isError, true, JSON.stringify(retired.content));
    assert.equal(retired.structuredContent?.deployment_id, cleanupID);
    assert.equal(retired.structuredContent?.draft_state, "missing");
    assert.equal(retired.structuredContent?.deploy_call, undefined);
    await assert.rejects(postDraft(definition), (error: unknown) => error instanceof ApiHttpError && error.status === 409);
  });
  await postDraft(definition);
  const draft = await router!.callTool(recoverDraft);
  assert.notEqual(draft.isError, true, JSON.stringify(draft.content));
  assert.equal(draft.structuredContent?.draft_state, "draft");
  assert.equal(draft.structuredContent?.operation_id, draftOperation);
  const deployment_id = draft.structuredContent?.deployment_id as string;
  assert.ok(deployment_id);
  cleanupID = deployment_id;
  assert.equal((await postDraft(definition)).id, deployment_id);
  await assert.rejects(postDraft({...definition, container_port: port === 65535 ? port - 1 : port + 1}),
    (error: unknown) => error instanceof ApiHttpError && error.status === 409 && error.code === "deployment_creation_definition_mismatch");
  const path = `${prefix}/${deployment_id}`;
  const operation_id = randomUUID();
  const check = clientToolCall("opencode", "yaaif_mcp_deployment_status", {
    deployment_id, expected_scope: reviewedScope(request.expectedContext), attempt: {action: "deploy", operation_id},
  });
  const beforeDispatch = await router!.callTool(check);
  assert.notEqual(beforeDispatch.isError, true);
  assert.equal(beforeDispatch.structuredContent?.deploy_state, "unconfirmed");
  assert.deepEqual(beforeDispatch.structuredContent?.deployment?.operation_attempt, {operation_id, action: "", state: "not_recorded"});

  const deploy = draft.structuredContent?.deploy_call as ReturnType<typeof clientToolCall> | undefined;
  if (draft.structuredContent?.definition_revision) {
    assert.ok(deploy);
    const args = deploy.arguments.arguments as Record<string, unknown>;
    assert.equal(args.expected_definition_revision, draft.structuredContent.definition_revision);
    const dispatched = await router!.callTool({...deploy, arguments: {...deploy.arguments, arguments: {...args, operation_id}}});
    assert.notEqual(dispatched.isError, true, JSON.stringify(dispatched.content));
  } else {
    await runtime.api.apiJSON("POST", path + "/deploy", {operation_id}, {...request, retryStaleSocket: false});
  }
  const deadline = Date.now() + 130_000;
  while (true) {
    const result = await router!.callTool(check);
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    const receipt = result.structuredContent?.deployment;
    assert.equal(receipt?.id, deployment_id);
    assert.notEqual(result.structuredContent?.deploy_state, "superseded");
    if (result.structuredContent?.deploy_state === "confirmed") {
      assert.equal(receipt.operation_attempt.operation_id, operation_id);
      assert.equal(receipt.operation_attempt.action, "deploy");
      assert.equal(receipt.operation_attempt.state, "current");
      assert.ok(receipt.operation_attempt.generation > 0);
      assert.equal(receipt.operation_attempt.generation, receipt.status.observed_generation);
      break;
    }
    assert.ok(Date.now() < deadline, `Operation did not reach its observed generation (phase=${receipt?.phase}, attempt=${receipt?.operation_attempt?.state}).`);
    await wait(2_000, undefined, {signal: t.signal});
  }
});

test("integration catalog ping (optional)", { skip }, async () => {
  const catalog = await runtime.api.agentJSON<{ items: unknown[] }>("GET", "/api/agents?limit=1");
  assert.ok(Array.isArray(catalog.items), "expected an agent catalog page");
});

test("integration local-tools list + smoke call (optional)", { skip }, async () => {
  const list = await runtime.api.agentJSON<{ names: string[] }>(
    "GET", "/api/local-tools?names_only=true&family=skill&limit=1",
  );
  assert.ok(Array.isArray(list.names) && list.names.length > 0, "expected local skill tools");

  const call = await runtime.api.agentJSON<{ is_error: boolean }>(
    "POST", "/api/local-tools/list_ambient_workflows/call",
    { arguments: {}, resolve_workspace: false },
  );
  assert.equal(call.is_error, false, "list_ambient_workflows returned a tool error");
});

test("integration ops correlate without seed returns 400 (optional)", { skip }, async () => {
  const probe = await probeOpsValidation(runtime.api, "correlate");
  assert.equal(probe.status, "validated", probe.detail);
});

test("integration ops flow-events rejects a missing request_id or metrics permission (optional)", { skip }, async (t) => {
  const probe = await probeOpsValidation(runtime.api, "flow-events");
  assert.notEqual(probe.status, "failed", probe.detail);
  if (probe.status === "permission_denied") t.diagnostic(probe.detail);
});
