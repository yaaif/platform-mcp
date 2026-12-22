import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AuthClient } from "../auth/oidc.js";
import { DeviceStateStore, finishDeviceState } from "../auth/deviceState.js";
import { SessionStore } from "../auth/store.js";
import { clientDescriptor, loadConfig } from "../config.js";
import { registerAuthTools } from "./registerAuth.js";
import type { Ctx } from "./ctx.js";

async function fixture(tenants: object[] = []) {
  let starts = 0;
  const server = http.createServer((req, res) => {
    req.resume(); req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.includes(".well-known")) res.end(JSON.stringify({ issuer: cfg.oidcAuthority }));
      else if (req.url?.endsWith("/auth/device")) {
        starts++; res.end(JSON.stringify({ device_code: "secret-device", user_code: "CODE", verification_uri: "http://example.invalid/device", expires_in: 300, interval: 5 }));
      } else { res.statusCode = 503; res.end("{}"); }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const home = await mkdtemp(join(tmpdir(), "yaaif-auth-tools-"));
  const cfg = { ...loadConfig(clientDescriptor("opencode")), stateHome: home, activeProfileId: "test",
    oidcAuthority: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  const store = SessionStore.forProfile(home, "test");
  const auth = new AuthClient(cfg, store);
  const handlers = new Map<string, (input: Record<string, unknown>) => Promise<any>>();
  const registration = { registerTool: (name: string, _schema: unknown, handler: any) => handlers.set(name, handler) } as unknown as McpServer;
  const ctx = { cfg, auth, telemetry: { increment: async () => {} }, profiles: {},
    api: { apiJSON: async (_method: string, path: string) =>
      path.endsWith("/active-tenant") ? { tenant_id: "t-1", tenant_context: "secret-grant", role: "ADMIN" } :
      path.endsWith("/tenants") ? tenants : [] } } as unknown as Ctx;
  registerAuthTools(registration, ctx);
  const call = (name: string, input = {}) => handlers.get(name)!(input);
  return { call, auth, store, starts: () => starts,
    states: new DeviceStateStore(store, cfg.oidcAuthority, cfg.oidcClientId), close: async () => {
      await auth.stopDevicePolling();
      server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r()));
      await rm(home, { recursive: true, force: true });
    } };
}

test("whoami and ensure_session report pending without issuing another device code", async () => {
  const f = await fixture();
  try {
    const login = await f.call("yaaif_login_device");
    assert.equal(login.structuredContent.status, "pending");
    assert.ok(login.structuredContent.attempt_id);
    for (const tool of ["yaaif_whoami", "yaaif_ensure_session"]) {
      const result = await f.call(tool, { login_if_needed: true });
      assert.equal(result.structuredContent.device_login.status, "pending");
      assert.equal(result.structuredContent.reauth_required, false);
      assert.equal(result.structuredContent.device_login.attempt_id, login.structuredContent.attempt_id);
      assert.ok(!JSON.stringify(result).includes("secret-device"));
    }
    assert.equal(f.starts(), 1);
  } finally { await f.close(); }
});

test("terminal tool outcomes require explicit restart and remain separate from tenant selection", async () => {
  const f = await fixture();
  try {
    await f.call("yaaif_login_device"); await f.auth.stopDevicePolling();
    await f.states.save(finishDeviceState((await f.states.load())!, "access_denied"));
    for (const tool of ["yaaif_whoami", "yaaif_ensure_session"]) {
      const result = await f.call(tool, { login_if_needed: true });
      assert.equal(result.structuredContent.device_login.code, "access_denied");
      assert.equal(result.structuredContent.device_login.restart_required, true);
    }
    const failed = await f.call("yaaif_login_device");
    assert.equal(failed.isError, true); assert.equal(failed.structuredContent.code, "access_denied");
    assert.equal(f.starts(), 1);
    await f.call("yaaif_login_device", { restart: true }); assert.equal(f.starts(), 2);
  } finally { await f.close(); }
});

test("temporary refresh failure is retryable across all auth tools and preserves credentials", async () => {
  const f = await fixture();
  try {
    await f.store.save({ tokens: { access_token: "old", refresh_token: "keep", expiry: new Date(0).toISOString() } });
    for (const tool of ["yaaif_whoami", "yaaif_ensure_session", "yaaif_login_device"]) {
      const result = await f.call(tool, { login_if_needed: true });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.code, "auth_temporarily_unavailable");
      assert.equal(result.structuredContent.retryable, true); assert.equal(result.structuredContent.reauth_required, false);
    }
    assert.equal(f.starts(), 0); assert.equal((await f.store.load())?.tokens.refresh_token, "keep");
  } finally { await f.close(); }
});

test("a valid saved session completes login without returning verification fields or starting authorization", async () => {
  const f = await fixture();
  try {
    await f.store.save({ tokens: { access_token: "existing", expiry: new Date(Date.now() + 300_000).toISOString() }, tenant_id: "chosen" });
    const result = await f.call("yaaif_login_device");
    assert.equal(result.structuredContent.status, "complete"); assert.equal(f.starts(), 0);
    assert.equal(result.structuredContent.tenant_id, "chosen");
    assert.equal(result.structuredContent.user_code, undefined);
  } finally { await f.close(); }
});

test("switching tenant does not show the signed grant", async () => {
  const f = await fixture([{ tenant_id: "t-1", tenant_name: "One", status: "active" }]);
  try {
    f.auth.setTenant = async () => ({ tenant_id: "t-1" }) as never;
    const result = await f.call("yaaif_set_tenant", { tenant_id: "t-1" });
    assert.equal(result.structuredContent.activated.role, "ADMIN");
    assert.ok(!JSON.stringify(result).includes("secret-grant"));
  } finally { await f.close(); }
});
