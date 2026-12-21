import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthClient } from "../auth/oidc.js";
import { SessionStore } from "../auth/store.js";
import { CLI_CLIENT, loadConfig } from "../config.js";
import type { Ctx } from "../tools/ctx.js";
import { ensureDevSession, authoringSelection } from "./devSession.js";

test("authoring selections discard unscoped IDs and reject late saves after a tenant or profile switch", async t => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-authoring-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cfg = loadConfig(CLI_CLIENT);
  cfg.stateHome = home;
  cfg.activeProfileId = "first";
  const store = SessionStore.forProfile(home, "first");
  const auth = new AuthClient(cfg, store);
  await store.save({ tokens: { access_token: "fixture", expiry: "2099-01-01T00:00:00Z" },
    tenant_id: "A", subject: "subject", dev_session_id: "legacy", dev_agent_id: "legacy-agent" });
  let tenant = "A";
  let switchDuringRequest = async () => {};
  let creates = 0;
  const ctx = { cfg, auth, api: { agentJSON: async (_method, _path, _body, opts) => {
    assert.equal(opts.expectedContext.tenant, tenant);
    creates++;
    await switchDuringRequest();
    return { session_id: "session-" + tenant, agent_id: "agent-" + tenant, tenant_id: tenant };
  } } } as Ctx;
  assert.equal((await authoringSelection(ctx)).session_id, undefined);
  assert.deepEqual(await ensureDevSession(ctx), { request: (await authoringSelection(ctx)).request, session_id: "session-A", agent_id: "agent-A", reused: false });
  await auth.setTenant("A", "Tenant A");
  assert.equal((await ensureDevSession(ctx)).reused, true);
  assert.equal((await authoringSelection(ctx, { session_id: "explicit" })).agent_id, undefined);
  switchDuringRequest = async () => { await auth.setTenant("B"); };
  await assert.rejects(() => ensureDevSession(ctx, { force_new: true }), /context changed/);
  assert.equal((await auth.session())?.tenant_name, undefined);
  assert.equal((await authoringSelection(ctx)).agent_id, undefined);
  tenant = "B";
  switchDuringRequest = async () => {};
  assert.deepEqual(await ensureDevSession(ctx), { request: (await authoringSelection(ctx)).request, session_id: "session-B", agent_id: "agent-B", reused: false });
  switchDuringRequest = async () => {
    cfg.activeProfileId = "second";
    await SessionStore.forProfile(home, "second").save({ tenant_id: "B", subject: "subject", tokens: { access_token: "fixture", expiry: "2099-01-01T00:00:00Z" } });
  };
  await assert.rejects(() => ensureDevSession(ctx, { force_new: true }), /context changed/);
  assert.equal((await authoringSelection(ctx)).session_id, undefined);
  assert.equal(creates, 4);
});
