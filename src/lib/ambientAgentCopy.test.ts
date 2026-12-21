import assert from "node:assert/strict";
import test from "node:test";
import type { Runtime } from "../runtime.js";
import { copyAmbientAgent } from "./ambientAgentCopy.js";

function runtime(profile: string, calls: Array<{ method: string; path: string; body?: unknown }>, conflict = false): Runtime {
  return {
    cfg: { activeProfileId: profile },
    api: {
      agentJSON: async (method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        if (path === "/api/ambient/agents/aa-1") return { id: "aa-1", agent_id: "a1", name: "Ambient", description: "Ambient agent", mode: "active", enabled: true, workflow_async_enabled: true, max_runs_per_hour: 5, max_tokens_per_day: 6000, max_tokens_per_run: 0, requires_approval: true, policy: { credential_id: "cred-1", allowed_webhook_host_suffixes: [".example.com"] } };
        if (path === "/api/agents/a1") return { id: "a1", name: "Workflow Agent" };
        if (path.startsWith("/api/agents?q=")) return { items: [{ id: "a-stage", name: "Workflow Agent" }] };
        if (path.startsWith("/api/ambient/agents?q=")) return { items: conflict ? [{ name: "Ambient" }] : [] };
        if (path === "/api/ambient/agents" && method === "POST") return { id: "aa-stage" };
        if (path === "/api/ambient/agents/aa-stage") return { ...calls.find(call => call.method === "POST")?.body as object, id: "aa-stage", workflow_async_override: false };
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Runtime;
}

test("ambient agent copy links destination workflow agent and disables config", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const preview = await copyAmbientAgent({ source, destination, ambientAgentId: "aa-1", dryRun: true });
  assert.equal(preview.conflict, false);
  assert.equal(preview.workflow_agent_id, "a-stage");
  assert.equal(calls.some((call) => call.method === "POST"), false);
  const copied = await copyAmbientAgent({ source, destination, expectedReview: preview.review, ambientAgentId: "aa-1", dryRun: false, confirm: true });
  assert.equal(copied.created.id, "aa-stage");
  const create = calls.find((call) => call.method === "POST");
  const body = create?.body as { agent_id: string; enabled: boolean; workflow_async_enabled: boolean; requires_approval: boolean };
  for (const [field, value] of Object.entries({max_runs_per_hour: 5, max_tokens_per_day: 6000, max_tokens_per_run: 0})) {
    assert.equal(preview[field], value);
    assert.equal(body[field], value);
  }
  assert.equal(body.agent_id, "a-stage");
  assert.equal(body.enabled, false);
  assert.equal(body.workflow_async_enabled, false);
  assert.equal(body.requires_approval, true);
  assert.doesNotMatch(JSON.stringify(body), /cred-1/);
  assert.match(JSON.stringify(body), /example.com/);
});

test("ambient agent copy refuses destination conflicts", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  await assert.rejects(() => copyAmbientAgent({
    source: runtime("prod", calls),
    destination: runtime("stage", calls, true),
    ambientAgentId: "aa-1",
    dryRun: false,
    confirm: true,
  }), /already exists/);
  assert.equal(calls.some((call) => call.method === "POST"), false);
});

test("ambient agent copy identifies a changed destination budget", async () => {
  const source = runtime("prod", []);
  const destination = runtime("stage", []);
  const read = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (method, path, body, opts) => {
    const saved = await read(method, path, body, opts);
    return path === "/api/ambient/agents/aa-stage" ? {...saved, max_tokens_per_day: 0} : saved;
  };
  const preview = await copyAmbientAgent({source, destination, ambientAgentId: "aa-1", dryRun: true});
  await assert.rejects(copyAmbientAgent({source, destination, expectedReview: preview.review, ambientAgentId: "aa-1", dryRun: false, confirm: true}), /max_tokens_per_day/);
});
