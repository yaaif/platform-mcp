import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PlanExecutionStore } from "./planExecution.js";

test("plan execution resume skips done steps", async () => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-plan-"));
  try {
    const store = new PlanExecutionStore(home);
    const saved = await store.save({
      slug: "demo",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      steps: [
        { id: "1", tool: "yaaif_agent_create", status: "done", result_ids: { agent_id: "a1" } },
        { id: "2", tool: "yaaif_skill_create", status: "failed", error: "boom" },
        { id: "3", tool: "yaaif_skill_map_agents_merge", status: "pending" },
      ],
    }, { tenant_id: "t", profile_id: "p" });
    const hint = store.resumeHint(saved);
    assert.equal(hint.complete, false);
    assert.equal(hint.next_step?.id, "2");
    assert.equal(hint.collected_ids.agent_id, "a1");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("colliding slugs keep distinct checkpoints across scoped and root legacy migration", async t => {
  const home = await mkdtemp(join(tmpdir(), "exact-plan-slug-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const store = new PlanExecutionStore(home);
  const scope = { profile_id: "review", tenant_id: "team" };
  const hash = createHash("sha256").update(JSON.stringify(["review", "team"])).digest("hex");
  const scoped = join(store.dir, "scopes", hash);
  await mkdir(scoped, { recursive: true });
  const plan = (slug: string) => ({ slug, ...scope, created_at: "old", updated_at: "old",
    steps: [{ id: slug, tool: "read", status: "done" as const, result_ids: { key: slug } }] });
  const files = [join(scoped, "a-b.json"), join(store.dir, "a-b.json")];
  await writeFile(files[0], JSON.stringify(plan("A/B")));
  await writeFile(files[1], JSON.stringify(plan("a b")));
  assert.equal(await store.get("a-b", scope), null);
  assert.equal(await store.get("A/B", { ...scope, tenant_id: "other" }), null);
  for (const f of files) await access(f);
  const slugs = ["a-b", "A-B", "A/B", "a b", "ø", "ß", "z".repeat(300)];
  await Promise.all(slugs.map(slug => store.save(plan(slug), scope)));
  for (const f of files) await assert.rejects(access(f), { code: "ENOENT" });
  assert.deepEqual((await store.list(scope)).map(p => p.slug).sort(), [...slugs].sort());
  for (const slug of slugs) assert.deepEqual((await store.get(slug, scope))!.steps, plan(slug).steps);
  const canonical = join(scoped, "by-slug", createHash("sha256").update(JSON.stringify("A/B")).digest("hex") + ".json");
  await writeFile(canonical, JSON.stringify(plan("different")));
  await assert.rejects(store.get("A/B", scope), /identity/);
});

test("resume preserves both producing steps for repeated result ID keys", () => {
  const hint = new PlanExecutionStore("unused").resumeHint({slug: "sample", created_at: "", updated_at: "",
    steps: [
      {id: "reader", tool: "create", status: "done", result_ids: {agent_id: "a"}},
      {id: "writer", tool: "create", status: "done", result_ids: {agent_id: "b"}},
      {id: "bind", tool: "bind", status: "pending"},
    ]});
  assert.deepEqual(hint.result_ids_by_step, {reader: {agent_id: "a"}, writer: {agent_id: "b"}});
  assert.deepEqual(hint.collected_ids, {agent_id: "b"});
});

test("a reviewed legacy checkpoint can be adopted by exactly one origin, preserving revision and results", async t => {
  const home = await mkdtemp(join(tmpdir(), "plan-adoption-"));
  t.after(() => rm(home, {recursive: true, force: true}));
  const store = new PlanExecutionStore(home);
  const legacy = {profile_id: "shared", tenant_id: "shared"};
  const scopes = ["https://one.test", "https://two.test"].map(url => ({...legacy, platform_origin: url + "|" + url + "/agent"}));
  const saved = await store.save({slug: "progress", created_at: "start", updated_at: "old",
    steps: [{id: "created", tool: "create", status: "done", result_ids: {agent_id: "recorded"}}]}, legacy);
  // Simulate a legacy migration interrupted after the canonical file appeared.
  await writeFile(join(store.dir, "progress.json"), JSON.stringify(saved));
  for (const scope of scopes) {
    assert.deepEqual(await store.list(scope), []);
    assert.equal(await store.get(saved.slug, scope), null);
    await assert.rejects(store.save(saved, scope), /requires origin review/);
  }
  const results = await Promise.allSettled(scopes.map(scope => store.adoptLegacy(saved.slug, scope, saved.revision!)));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  for (const [index, result] of results.entries()) {
    const adopted = await store.get(saved.slug, scopes[index]);
    if (result.status === "rejected") assert.equal(adopted, null);
    else assert.deepEqual(adopted, {...saved, platform_origin: scopes[index].platform_origin});
  }
  assert.deepEqual(await store.list(legacy), []);
});
