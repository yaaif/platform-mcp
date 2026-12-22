import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AuthClient } from "../auth/oidc.js";
import type { Config } from "../config.js";
import { writePackageArtifact } from "../lib/packageRegistry.js";
import { ApiClient, boundedErrorText, ApiHttpError } from "./http.js";

test("a completed package upload with a lost response reaches the registry once", async t => {
  let uploads = 0;
  const registry = createServer(async (req, res) => {
    if (req.method === "PUT") {
      for await (const _chunk of req) { /* Accept the entire archive before dropping the response. */ }
      uploads++;
      req.socket.destroy();
    } else res.end("{}");
  });
  await new Promise<void>(resolve => registry.listen(0, "127.0.0.1", resolve));
  t.after(() => { registry.closeAllConnections(); return new Promise<void>(resolve => registry.close(() => resolve())); });
  const api = new ApiClient({ apiBaseUrl: `http://127.0.0.1:${(registry.address() as AddressInfo).port}` } as Config,
    { accessToken: async () => ({ token: "fixture", session: { tenant_id: "t" } }) } as AuthClient);
  await api.apiJSON("GET", "/warm");
  await assert.rejects(writePackageArtifact(api, "pkg", 2, "1", "absent",
    {platform: "linux", entrypoint: "server", archive_format: "zip"}, {filename: "server.zip", body: Buffer.from("fixture")}));
  assert.equal(uploads, 1);
});

test("short error bodies pass through trimmed", () => {
  assert.equal(boundedErrorText("  not found\n"), "not found");
});

test("long error bodies are cut and say how much", () => {
  const out = boundedErrorText(`<html>${"x".repeat(5000)}</html>`);
  assert.ok(out.length < 560);
  assert.match(out, /^<html>x+/);
  assert.match(out, /\[truncated \d+ chars\]$/);
});


test("structured diagnostics cannot create unbounded tool error output", () => {
  const error = new ApiHttpError("bounded",422,{error_code:"x".repeat(200),details:Array.from({length:100},()=>"d".repeat(3000)),files:Array.from({length:100},()=>"p".repeat(900))});
  assert.equal(error.code!.length,128);
  assert.equal(error.details.length,50);
  assert.equal(error.details[0].length,1000);
  assert.equal(error.files.length,50);
  assert.equal(error.files[0].length,512);
});

test("refused calls tell the model the next step", async t => {
  let status = 403;
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end('{"error":"forbidden: missing permission api.skills.write"}');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const api = new ApiClient({ apiBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` } as Config,
    { accessToken: async () => ({ token: "fixture", session: { tenant_id: "t" } }) } as AuthClient);
  const call = () => api.apiJSON("POST", "/api/x", {});
  await assert.rejects(call, /failed \(403\): .*api\.skills\.write[\s\S]*do not retry[\s\S]*administrator/);
  status = 401;
  await assert.rejects(call, /yaaif_login_device/);
  status = 413;
  await assert.rejects(call, /split it into smaller files/);
  status = 409;
  await assert.rejects(call, (error: Error) => !error.message.includes("Next step"));
});

test("a tenant other than the token's home tenant is reached with a cached grant", async t => {
  const jwt = (claims: object) => `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
  let issued = 0, lifetime = 3_600_000, tenant = "home";
  const seen: (string | undefined)[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/api/users/me/active-tenant") {
      const wanted = JSON.parse(body);
      assert.deepEqual(wanted, { tenant_id: tenant, remember: false });
      if (tenant === "foreign") { res.writeHead(403); res.end('{"error":"not a member"}'); return; }
      res.end(JSON.stringify({ tenant_id: tenant, tenant_context: `grant-${tenant}-${++issued}`, expires_at: new Date(Date.now() + lifetime).toISOString() }));
      return;
    }
    seen.push(req.headers["x-yaaif-tenant-context"] as string | undefined);
    res.end("{}");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = new ApiClient({ apiBaseUrl: base, agentBaseUrl: base, controlPlaneBaseUrl: base } as Config,
    { accessToken: async () => ({ token: jwt({ sub: "user", platform_tenant_id: "home" }), session: { tenant_id: tenant } }) } as AuthClient);
  await api.apiJSON("GET", "/api/x");
  assert.deepEqual([seen, issued], [[undefined], 0]);
  tenant = "other";
  await api.apiJSON("GET", "/api/x");
  await api.controlPlaneJSON("GET", "/api/x");
  await api.agentBytes("/file", 10).catch(() => {});
  assert.deepEqual([seen.slice(1), issued], [["grant-other-1", "grant-other-1", "grant-other-1"], 1]);
  tenant = "third";
  lifetime = 30_000; // Inside the renewal window, so the next call asks again.
  await api.apiJSON("GET", "/api/x");
  await api.apiJSON("GET", "/api/x");
  assert.deepEqual(seen.slice(4), ["grant-third-2", "grant-third-3"]);
  tenant = "foreign";
  await assert.rejects(api.apiJSON("GET", "/api/x"), /not a member/);
  assert.equal(seen.length, 6);
});
