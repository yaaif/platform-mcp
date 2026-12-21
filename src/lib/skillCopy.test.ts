import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import type { Runtime } from "../runtime.js";
import { ApiHttpError } from "../client/http.js";
import { copySkill, SkillCopyInterrupted } from "./skillCopy.js";

const governance = { data_classification: "confidential", personal: true };

function runtime(profile: string, calls: Array<{ method: string; path: string; body?: unknown }>, options: {
  conflict?: boolean; interrupt?: boolean; interruptScaffold?: boolean; editBeforeActivation?: boolean; sourceDisabled?: boolean; changeGovernance?: boolean;
} = {}): Runtime {
  let { interrupt, interruptScaffold } = options;
  const files = new Map<string,string>();
  let staged = options.conflict ? {...governance,id:"copied",created_at:"existing",enabled:false} : undefined;
  return {
    cfg: { activeProfileId: profile, client: { updatedBy: `test-${profile}` } },
    api: {
      agentJSON: async (method: string, path: string, body?: unknown, opts?: {headers?: Record<string, string>}) => {
        calls.push({ method, path, body });
        if (path === "/api/skills?ids=demo&limit=1") return { items: [{ id: "demo", ...governance, enabled: !options.sourceDisabled, description: "Demo", instruction: "Use it", tools: ["tool_a"] }] };
        if (path === "/api/skill-files/tree?scope=catalog&path=demo") return { root: { kind: "directory", children: [
          { path: "demo/SKILL.md", kind: "file" },
          { path: "demo/references/guide.md", kind: "file" },
          { path: "demo/credentials.yaml", kind: "file" },
          { path: "demo/id_rsa.pem", kind: "file" },
        ] } };
        if (method === "GET" && profile === "stage" && path.includes("/skill-files/content?")) {
          const file = new URL(path,"https://example.invalid").searchParams.get("path")!;
          if (!files.has(file)) throw new ApiHttpError("missing",404);
          return {content:files.get(file), etag: `"${createHash("sha256").update(files.get(file)!).digest("hex")}"`};
        }
        if (path.includes("SKILL.md")) return { content: "---\nname: demo\n---\nUse it" };
        if (path.includes("guide.md")) return { content: "Guide" };
        if (path.includes("credentials.yaml")) return { content: "password: secret" };
        if (path.includes("id_rsa.pem")) return { content: "-----BEGIN PRIVATE KEY-----\nabc" };
        if (path === "/api/skills?ids=copied&limit=1") return { items: staged ? [staged] : [] };
        if (path === "/api/skills" && method === "POST") {
          const create = body as typeof governance & {enabled: boolean};
          assert.equal(create.enabled, false);
          assert.equal(create.data_classification, governance.data_classification);
          assert.equal(create.personal, governance.personal);
          staged = { ...governance, personal: !options.changeGovernance, id: "copied", created_at: "creation-1", enabled: false };
          files.set("copied/SKILL.md", "scaffold");
          return {...staged, ...(options.interruptScaffold && {content_hash: createHash("sha256").update("scaffold").digest("hex")})};
        }
        if (path === "/api/skill-files/content?scope=tenant_catalog" && (method === "PUT" || method === "POST")) {
          const file = body as {path:string;content:string};
          assert.equal(method,files.has(file.path) ? "PUT" : "POST");
          if (options.interruptScaffold && file.path.endsWith("SKILL.md")) {
            assert.equal(opts?.headers?.["If-Match"], `"${createHash("sha256").update("scaffold").digest("hex")}"`);
            if (interruptScaffold) {interruptScaffold = false; throw new Error("connection closed before the write");}
          }
          if (interrupt && file.path.endsWith("guide.md")) { interrupt=false;throw new Error("write interrupted"); }
          files.set(file.path,file.content);
          return {path:file.path};
        }
        if (["/api/skills/activate-verified/governance", "/api/skills/verify-staged/governance"].includes(path) && method === "POST") {
          const manifest = body as {skill_id:string; expected_created_at:string; files:Array<{path:string;sha256:string}>};
          assert.equal(manifest.expected_created_at, staged!.created_at);
          assert.deepEqual((body as {expected_governance:typeof governance}).expected_governance,governance);
          if (options.editBeforeActivation) files.set("copied/SKILL.md","another editor");
          for (const file of manifest.files) {
            if (file.sha256 !== createHash("sha256").update(files.get(file.path)!).digest("hex")) {
              throw new ApiHttpError("file changed",409,{error_code:"verified_file_conflict",files:[file.path]});
            }
          }
          if (path.includes("verify-staged")) assert.equal(body.expected_enabled, staged!.enabled);
          else staged!.enabled = true;
          return staged;
        }
        throw new Error(`unexpected ${method} ${path}`);
      },
    },
  } as unknown as Runtime;
}

test("skill copy previews and writes safe files with a remapped id", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const preview = await copySkill({ source, destination, skillId: "demo", newSkillId: "copied", dryRun: true });
  assert.equal(preview.conflict, false);
  assert.equal(preview.personal, true);
  assert.equal(preview.data_classification, "confidential");
  assert.equal(preview.files.length, 2);
  assert.equal(preview.excluded.length, 2);
  assert.equal(calls.some((call) => call.method === "POST"), false);
  const copied = await copySkill({ source, destination, expectedReview: preview.review, skillId: "demo", newSkillId: "copied", dryRun: false, confirm: true });
  assert.equal(copied.created.id, "copied");
  const writes = calls.filter((call) => call.path === "/api/skill-files/content?scope=tenant_catalog");
  assert.equal(writes.length, 2);
  assert.ok(writes.every((call) => String((call.body as { path: string }).path).startsWith("copied/")));
  assert.match(String((writes[0].body as { content: string }).content), /name: copied/);
  assert.doesNotMatch(JSON.stringify(writes), /PRIVATE KEY|password: secret/);
});

test("skill copy refuses destination conflicts", async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  await assert.rejects(() => copySkill({
    source: runtime("prod", calls),
    destination: runtime("stage", calls, { conflict: true }),
    skillId: "demo",
    newSkillId: "copied",
    dryRun: false,
    confirm: true,
  }), /already exists/);
  assert.equal(calls.some((call) => call.method === "POST"), false);
});

test("a staged skill remains disabled after a file failure and resumes without creating it again", async () => {
  const calls: Array<{method:string;path:string;body?:unknown}> = [];
  const options = {source:runtime("prod", calls),destination:runtime("stage", calls, { interrupt: true }),
    skillId:"demo",newSkillId:"copied",dryRun:false,confirm:true};
  let token: string | undefined;
  const preview = await copySkill({...options, dryRun: true});
  await assert.rejects(copySkill({...options, expectedReview: preview.review}), (err: SkillCopyInterrupted) => {
    assert.deepEqual(err.receipt.verified_files,["copied/SKILL.md"]);
    token = err.receipt.resume_token as string;
    return !!token;
  });
  assert.ok(!calls.some(call => call.path==="/api/skills/activate-verified/governance"));
  const result = await copySkill({...options,resumeToken:token});
  assert.equal(result.created.id,"copied");
  assert.equal(calls.filter(call => call.method==="POST" && call.path==="/api/skills").length,1);
  assert.equal(calls.filter(call => call.path==="/api/skills/activate-verified/governance").length,1);
});

test("skill activation reports the changed path and resume preserves the editor's contents", async () => {
  const calls: Array<{method:string;path:string;body?:unknown}> = [];
  const options = {source:runtime("prod",calls),destination:runtime("stage", calls, { editBeforeActivation: true }),
    skillId:"demo",newSkillId:"copied",dryRun:false,confirm:true};
  let resumeToken: string | undefined;
  const preview = await copySkill({...options, dryRun: true});
  await assert.rejects(copySkill({...options, expectedReview: preview.review}), (err: SkillCopyInterrupted) => {
    assert.deepEqual(err.receipt.review_files, ["copied/SKILL.md"]);
    resumeToken = err.receipt.resume_token as string;
    return err.receipt.code === "verified_file_conflict";
  });
  calls.length = 0;
  await assert.rejects(copySkill({...options,resumeToken}), /edited staged file/);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("a pre-manifest staging receipt resumes through verified activation", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const options = {source:runtime("prod",calls),destination:runtime("stage", calls, { interrupt: true }),
    skillId:"demo",newSkillId:"copied",dryRun:false,confirm:true};
  const preview = await copySkill({...options, dryRun: true});
  await assert.rejects(copySkill({...options, expectedReview: preview.review}), SkillCopyInterrupted);
  const create = calls.find(call => call.path === "/api/skills" && call.method === "POST")!.body as Record<string,unknown>;
  const files = [
    ["copied/references/guide.md","Guide"],
    ["copied/SKILL.md","---\nname: copied\n---\nUse it"],
  ].sort(([a],[b]) => a.localeCompare(b));
  const {data_classification, personal, creation_operation_id, creation_review_digest, ...legacyBody} = create;
  const originalReceipt = createHash("sha256").update(JSON.stringify(["prod","stage","demo","creation-1",true,
    {...legacyBody,scaffold:{include_references:true,include_examples:true}},files])).digest("hex");
  const legacy = {...options, resumeToken: originalReceipt};
  const recovery = await copySkill({...legacy, dryRun: true});
  assert.equal(recovery.requires_scope_review, true);
  const before = calls.length;
  await assert.rejects(copySkill(legacy), /fresh copy preview/);
  assert.ok(calls.slice(before).every(call => call.method === "GET"));
  const finished = await copySkill({...legacy, expectedReview: recovery.review});
  assert.equal(finished.created.id,"copied");
  assert.equal(calls.filter(call => call.path === "/api/skills/activate-verified/governance").length,1);
});

test("a disabled source stays disabled and keeps its governance", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const options = {
    source: runtime("prod", calls, { sourceDisabled: true }), destination: runtime("stage", calls),
    skillId: "demo", newSkillId: "copied", dryRun: false, confirm: true,
  };
  const preview = await copySkill({...options, dryRun: true});
  const result = await copySkill({...options, expectedReview: preview.review});
  const [skill] = result.created.verified.items;
  assert.equal(skill.enabled, false);
  assert.equal(skill.data_classification, governance.data_classification);
  assert.equal(skill.personal, governance.personal);
  assert.ok(calls.every(call => !call.path.includes("activate-verified")));
});

test("staged governance mismatches stop the copy before any files are written", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const options = {
    source: runtime("prod", calls), destination: runtime("stage", calls, { changeGovernance: true }),
    skillId: "demo", newSkillId: "copied", dryRun: false, confirm: true,
  };
  const preview = await copySkill({...options, dryRun: true});
  await assert.rejects(copySkill({...options, expectedReview: preview.review}), (error: SkillCopyInterrupted) => {
    assert.equal(error.receipt.code, "skill_governance_conflict");
    assert.deepEqual(error.receipt.expected_governance, governance);
    return true;
  });
  assert.deepEqual(calls.filter(call => call.method !== "GET").map(call => call.path), ["/api/skills"]);
});

test("a first skill copy is bound to the reviewed bytes, governance, enablement and tenant", async () => {
  const calls = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const options = {source, destination, skillId: "demo", newSkillId: "copied", sourceTenantId: "a", destinationTenantId: "b"};
  const preview = await copySkill({...options, dryRun: true});
  const file = preview.files.find(file => file.source === "demo/SKILL.md");
  assert.equal(file?.sha256, createHash("sha256").update("---\nname: copied\n---\nUse it").digest("hex"));
  const apply = {...options, dryRun: false, confirm: true};
  await assert.rejects(copySkill(apply), /fresh copy preview/);
  await assert.rejects(copySkill({...apply, expectedReview: preview.review, destinationTenantId: "other"}), /scope/);
  const read = source.api.agentJSON.bind(source.api);
  let change = "files";
  source.api.agentJSON = async (...args) => {
    const view = await read(...args);
    if (args[1].includes("demo%2FSKILL.md") && change === "files") return {content: view.content.replace("Use it", "Run it")};
    if (args[1].startsWith("/api/skills?") && change !== "files") {
      return {items: [{...view.items[0], [change]: change === "data_classification" ? "public" : false}]};
    }
    return view;
  };
  for (change of ["files", "enabled", "personal", "data_classification"]) {
    await assert.rejects(copySkill({...apply, expectedReview: preview.review}), new RegExp("changed since review.*" + change));
  }
  assert.ok(calls.every(call => call.method === "GET"));
});

test("a first disabled copy detects an edited file after individual file readback", async () => {
  const calls: Array<{method: string; path: string; body?: unknown}> = [];
  const options = {skillId: "demo", newSkillId: "copied", source: runtime("prod", calls, {sourceDisabled: true}),
    destination: runtime("stage", calls, {editBeforeActivation: true})};
  const {review} = await copySkill({...options, dryRun: true});
  await assert.rejects(copySkill({...options, dryRun: false, confirm: true, expectedReview: review}), err => {
    assert.ok(err instanceof SkillCopyInterrupted);
    assert.equal(err.receipt.failed_step, "verify_files");
    assert.equal(err.receipt.code, "verified_file_conflict");
    assert.deepEqual(err.receipt.review_files, ["copied/SKILL.md"]);
    assert.ok(err.receipt.resume_token);
    return true;
  });
  const verification = calls.find(call => call.path === "/api/skills/verify-staged/governance");
  assert.equal(verification?.body.expected_enabled, false);
  assert.equal(verification.body.files.length, 2);
  assert.ok(calls.every(call => !call.path.includes("activate-verified")));
});

test("scoped skill resume rejects matching staging data under changed endpoints or tenants", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls, {interrupt: true});
  Object.assign(source.cfg, {apiBaseUrl: "https://source.test", agentBaseUrl: "https://source.test/agent"});
  Object.assign(destination.cfg, {apiBaseUrl: "https://destination.test", agentBaseUrl: "https://destination.test/agent"});
  const options = {source, destination, skillId: "demo", newSkillId: "copied", sourceTenantId: "source-tenant",
    destinationTenantId: "destination-tenant", confirm: true};
  const {review} = await copySkill({...options, dryRun: true});
  let token: string;
  await assert.rejects(copySkill({...options, dryRun: false, expectedReview: review}), (error: SkillCopyInterrupted) => {
    token = error.receipt.resume_token as string;
    return token.startsWith("v2:");
  });
  const before = calls.length;
  const resume = {...options, dryRun: false, resumeToken: token!};
  for (const changed of [{sourceTenantId: "other"}, {destinationTenantId: "other"}]) {
    await assert.rejects(copySkill({...resume, ...changed}), /platform scope changed/);
  }
  for (const ctx of [source, destination]) {
    for (const key of ["apiBaseUrl", "agentBaseUrl"] as const) {
      const original = ctx.cfg[key];
      ctx.cfg[key] = "https://repointed.test";
      await assert.rejects(copySkill(resume), /platform scope changed/);
      ctx.cfg[key] = original;
    }
  }
  assert.ok(calls.slice(before).every(call => call.method === "GET"));
  assert.equal((await copySkill(resume)).created.id, "copied");
});

test("the original scaffold can be resumed after the first write fails, with an ETag precondition", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const options = {source: runtime("prod", calls), destination: runtime("stage", calls, {interruptScaffold: true}),
    skillId: "demo", newSkillId: "copied", confirm: true};
  const {review} = await copySkill({...options, dryRun: true});
  let token: string;
  await assert.rejects(copySkill({...options, dryRun: false, expectedReview: review}), (err: SkillCopyInterrupted) => {
    token = err.receipt.resume_token as string;
    return token.startsWith("v3:") && err.receipt.failed_step === "write_files";
  });
  const resume = {...options, dryRun: false, resumeToken: token!};
  const read = options.destination.api.agentJSON.bind(options.destination.api);
  let edited = true;
  options.destination.api.agentJSON = async (...args) => {
    const reply = await read(...args);
    return edited && args[0] === "GET" && args[1].includes("copied%2FSKILL.md") ? {...reply, content: "editor's change"} : reply;
  };
  const before = calls.length;
  await assert.rejects(copySkill(resume), /edited staged file/);
  assert.ok(calls.slice(before).every(call => call.method === "GET"));
  edited = false;
  assert.equal((await copySkill(resume)).created.id, "copied");
  assert.equal(calls.filter(call => call.method === "POST" && call.path === "/api/skills").length, 1);
});

test("a lost skill creation response is recovered by operation ID without another create", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls, {interruptScaffold: true});
  const request = destination.api.agentJSON.bind(destination.api);
  let committed: Record<string, unknown>;
  let wrongReceipt = false;
  let createCount = 0;
  destination.api.agentJSON = async (...args) => {
    if (args[0] === "POST" && args[1] === "/api/skills") {
      createCount++;
      const staged = await request(...args);
      committed = {operation_id: args[2].creation_operation_id, skill_id: staged.id, created_at: staged.created_at,
        review_digest: args[2].creation_review_digest, scaffold_digest: staged.content_hash};
      throw new Error("create response lost");
    }
    if (args[1].startsWith("/api/skills/creation-receipts/")) {
      assert.equal(args[1], "/api/skills/creation-receipts/" + committed.operation_id);
      return {...committed, ...(wrongReceipt && {skill_id: "other"})};
    }
    return request(...args);
  };
  const options = {source, destination, skillId: "demo", newSkillId: "copied", sourceTenantId: "a", destinationTenantId: "b", confirm: true};
  const {review} = await copySkill({...options, dryRun: true});
  let recoverCreationId: string;
  await assert.rejects(copySkill({...options, dryRun: false, expectedReview: review}), (error: SkillCopyInterrupted) => {
    recoverCreationId = error.receipt.creation_operation_id as string;
    assert.equal(recoverCreationId, committed.operation_id);
    return error.receipt.outcome === "unknown";
  });
  const read = {...options, dryRun: true, recoverCreationId: recoverCreationId!};
  wrongReceipt = true;
  await assert.rejects(copySkill(read), /does not match/);
  wrongReceipt = false;
  await assert.rejects(copySkill({...read, sourceTenantId: "other"}), /does not match/);
  const preview = await copySkill(read);
  assert.ok(preview.resume_token?.startsWith("v3:"));
  // Model a transient error on the first file write after the staging receipt has been resolved.
  await assert.rejects(copySkill({...read, dryRun: false}), SkillCopyInterrupted);
  const verified = await copySkill({...options, dryRun: false, resumeToken: preview.resume_token});
  assert.equal(verified.created.id, "copied");
  assert.equal(createCount, 1);
});

test("the preview operation ID reconciles skill replay without repeating creation", async () => {
  const calls: Array<{method: string; path: string}> = [];
  const source = runtime("prod", calls);
  const destination = runtime("stage", calls);
  const request = destination.api.agentJSON.bind(destination.api);
  let receipt: Record<string, unknown>;
  let writes = 0;
  destination.api.agentJSON = async (...args) => {
    if (args[0] === "POST" && args[1] === "/api/skills") {
      writes++;
      const saved = await request(...args);
      receipt = {
        operation_id: args[2].creation_operation_id, skill_id: saved.id, created_at: saved.created_at,
        review_digest: args[2].creation_review_digest, scaffold_digest: createHash("sha256").update("scaffold").digest("hex"),
      };
      throw new Error("creation committed but response was lost");
    }
    if (args[1].startsWith("/api/skills/creation-receipts/")) {
      assert.equal(args[1], "/api/skills/creation-receipts/" + receipt.operation_id);
      return receipt;
    }
    if (args[1] === "/api/skills/verify-staged/governance") return {verified: true};
    return request(...args);
  };
  const options = {source, destination, skillId: "demo", newSkillId: "copied", confirm: true};
  const preview = await copySkill({...options, dryRun: true});
  const apply = {...options, dryRun: false, expectedReview: preview.review, creationOperationId: preview.creation_operation_id};
  assert.match(preview.creation_operation_id, /^[0-9a-f-]{36}$/);
  await assert.rejects(copySkill(apply), SkillCopyInterrupted);
  assert.equal(receipt.operation_id, preview.creation_operation_id);
  assert.equal((await copySkill(apply)).created.id, "copied");
  assert.equal((await copySkill(apply)).created.id, "copied");
  assert.equal(writes, 1);
  assert.equal(calls.filter(call => call.path === "/api/skills/activate-verified/governance").length, 1);
});
