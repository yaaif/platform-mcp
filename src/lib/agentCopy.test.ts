import assert from "node:assert/strict";
import test from "node:test";
import type { Runtime } from "../runtime.js";
import { copyAgent } from "./agentCopy.js";

function runtime(profile: string, calls: Array<{ method: string; path: string; body?: unknown }>, conflict = false): Runtime {
  return {
    cfg: { activeProfileId: profile },
    api: {
      agentJSON: async (method: string, path: string, body?: unknown) => {
        calls.push({ method, path, body });
        if (path === "/api/agents/a1") return { id: "a1", name: "Support", description: "Support agent", goal_prompt: "Help users", agent_type: "workflow", skill_ids: ["skill-1"], enabled: true };
        if (path.startsWith("/api/agents?q=")) return { items: conflict ? [{ name: "Support" }] : [] };
        if (path === "/api/agents" && method === "POST") return { id: "a2" };
        if (path === "/api/agents/a2") return { ...calls.find(c => c.method === "POST")?.body as object, id: "a2" };
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Runtime;
}

test("agent copy preserves definition but disables it and drops mappings", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const preview = await copyAgent({ source, destination, agentId: "a1", dryRun: true });
  assert.equal(preview.conflict, false);
  assert.deepEqual(preview.required_skill_ids, ["skill-1"]);
  assert.equal(calls.some((call) => call.method === "POST"), false);
  const copied = await copyAgent({ source, destination, agentId: "a1", expectedReview: preview.review, dryRun: false, confirm: true });
  assert.equal(copied.created.id, "a2");
  const create = calls.find((call) => call.method === "POST");
  const body = create?.body as { enabled: boolean; skill_ids: string[]; agent_type: string };
  assert.equal(body.enabled, false);
  assert.equal(body.agent_type, "workflow");
  assert.deepEqual(body.skill_ids, []);
  assert.doesNotMatch(JSON.stringify(body), /spec_id|slot_key/);
});

test("agent copy refuses destination conflicts", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  await assert.rejects(() => copyAgent({
    source: runtime("prod", calls),
    destination: runtime("stage", calls, true),
    agentId: "a1",
    dryRun: false,
    confirm: true,
  }), /already exists/);
  assert.equal(calls.some((call) => call.method === "POST"), false);
});

test("agent copy reports the created ID when the saved definition differs", async () => {
  const calls = [];
  const destination = runtime("stage", calls);
  const read = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (...args) => {
    const result = await read(...args);
    return args[1] === "/api/agents/a2" ? {...result, enabled: true, skill_ids: ["unexpected"]} : result;
  };
  const options = {source: runtime("prod", calls), destination, agentId: "a1"};
  const preview = await copyAgent({...options, dryRun: true});
  await assert.rejects(copyAgent({...options, expectedReview: preview.review, dryRun: false, confirm: true}),
    /a2.*enabled.*skill_ids/);
});

test("an agent creation without an ID never verifies by name", async () => {
  const calls = [];
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  destination.api.agentJSON = async (...args) => {
    const row = await request(...args);
    return args[0] === "POST" ? {} : row;
  };
  const options = {source: runtime("prod", calls), destination, agentId: "a1"};
  const preview = await copyAgent({...options, dryRun: true});
  await assert.rejects(copyAgent({...options, expectedReview: preview.review, dryRun: false, confirm: true}), /returned no ID/);
  assert.equal(calls.at(-1).method, "POST");
});

test("agent apply checks the reviewed description and goal before creating", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const options = {source, destination: runtime("stage", calls), agentId: "a1"};
  const preview = await copyAgent({...options, dryRun: true});
  assert.equal(preview.goal_prompt, "Help users");
  assert.equal(preview.description, "Support agent");
  const request = source.api.agentJSON.bind(source.api);
  source.api.agentJSON = async (...args) => ({...await request(...args), description: "Changed", goal_prompt: "Changed"});
  await assert.rejects(copyAgent({...options, expectedReview: preview.review, confirm: true, dryRun: false}), /description, goal_prompt/);
  assert.ok(calls.every(call => call.method === "GET"));
});
