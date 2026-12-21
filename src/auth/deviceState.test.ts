import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AuthClient, DeviceLoginError } from "./oidc.js";
import { DeviceStateStore } from "./deviceState.js";
import { SessionStore } from "./store.js";
import { clientDescriptor, type Config } from "../config.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function eventually(check: () => Promise<boolean>) {
  const end = Date.now() + 5000;
  while (!await check()) { assert.ok(Date.now() < end, "condition timed out"); await delay(15); }
}
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "yaaif-durable-auth-"));
  const calls = { starts: 0, polls: 0, refreshes: 0, grants: 0, approved: false,
    responses: [] as (string | number)[], pollTimes: [] as number[], polling: 0, maxPolling: 0,
    hold: undefined as (() => void) | undefined, holdNext: false, refreshFailure: false };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/auth/device")) {
        calls.starts++;
        res.end(JSON.stringify({ device_code: `device-${calls.starts}`, user_code: `CODE-${calls.starts}`,
          verification_uri: "http://example.invalid/device", expires_in: 30, interval: 0.05 })); return;
      }
      if (new URLSearchParams(body).get("grant_type") === "refresh_token") {
        calls.refreshes++;
        if (calls.refreshFailure) { res.statusCode = 503; res.end("{}"); return; }
        res.end(JSON.stringify({ access_token: "refreshed", refresh_token: "new-refresh", expires_in: 300 })); return;
      }
      calls.polls++; calls.pollTimes.push(Date.now()); calls.polling++;
      calls.maxPolling = Math.max(calls.maxPolling, calls.polling);
      const respond = () => {
        calls.polling--;
        const next = calls.responses.shift();
        if (next === "disconnect") { req.socket.destroy(); return; }
        if (typeof next === "number") { res.statusCode = next; res.end("{}"); return; }
        if (typeof next === "string" || !calls.approved) {
          res.statusCode = 400; res.end(JSON.stringify({ error: next || "authorization_pending" })); return;
        }
        calls.grants++;
        res.end(JSON.stringify({ access_token: "access", refresh_token: "refresh", expires_in: 300 }));
      };
      if (calls.holdNext) { calls.holdNext = false; calls.hold = respond; } else respond();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const authority = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cfg = { client: clientDescriptor("opencode"), oidcAuthority: authority, oidcClientId: "yaaif-opencode",
    oidcScopes: ["openid"], stateHome: home, activeProfileId: "test" } as Config;
  const store = SessionStore.forProfile(home, "test");
  const auths: AuthClient[] = [];
  const client = (config = cfg) => { const auth = new AuthClient(config, SessionStore.forProfile(home, config.activeProfileId));
    auth.minPollSec = 0; auths.push(auth); return auth; };
  const states = new DeviceStateStore(store, authority, cfg.oidcClientId);
  return { home, calls, authority, cfg, store, states, client, close: async () => {
    const stopped = Promise.all(auths.map(auth => auth.stopDevicePolling()));
    calls.hold?.();
    server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r()));
    await stopped;
    await rm(home, { recursive: true, force: true });
  } };
}

test("background completion followed by a delayed retry reuses saved session and tenant", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    const first = await auth.deviceLogin(); f.calls.approved = true;
    await eventually(async () => Boolean(await auth.session()));
    await auth.setTenant("selected-tenant");
    const retry = await auth.deviceLogin();
    assert.equal(retry.status, "complete"); assert.equal(retry.user_code, first.user_code);
    assert.equal(retry.session?.tenant_id, "selected-tenant"); assert.equal(f.calls.starts, 1);
    const state = await readFile(f.states.path, "utf8");
    assert.ok(!state.includes('"verifier"')); assert.ok(!state.includes('"device_code"'));
    assert.equal((await stat(f.states.path)).mode & 0o777, 0o600);
  } finally { await f.close(); }
});

test("simultaneous clients start exactly one attempt and coordinate token polling", async () => {
  const f = await fixture();
  try {
    const a = f.client(), b = f.client();
    const results = await Promise.all([a.deviceLogin(), b.deviceLogin(), a.deviceLogin()]);
    assert.equal(new Set(results.map((r) => r.user_code)).size, 1); assert.equal(f.calls.starts, 1);
    f.calls.approved = true;
    const done = await b.deviceLogin({ wait: true, timeout_ms: 3000 });
    assert.equal(done.status, "complete"); assert.equal(f.calls.maxPolling, 1); assert.equal(f.calls.grants, 1);
  } finally { await f.close(); }
});

test("stopping an in-flight device poll waits for its filesystem lock to be released", async () => {
  const f = await fixture();
  const auth = f.client();
  try {
    f.calls.holdNext = true;
    await auth.deviceLogin();
    await eventually(async () => Boolean(f.calls.hold));
    await auth.stopDevicePolling();
    assert.equal(existsSync(join(f.home, "auth-state.lock")), false);
  } finally {
    await f.close();
  }
});

async function child(f: Awaited<ReturnType<typeof fixture>>, wait: boolean) {
  const source = `import {AuthClient} from ${JSON.stringify(new URL("./oidc.ts", import.meta.url).href)};
import {SessionStore} from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
const cfg=JSON.parse(process.env.AUTH_CONFIG);
const auth=new AuthClient(cfg,SessionStore.forProfile(cfg.stateHome,cfg.activeProfileId));auth.minPollSec=0;
console.log(JSON.stringify(await auth.deviceLogin({wait:${wait},timeout_ms:4000})));await auth.stopDevicePolling();`;
  const cp = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], {
    env: { ...process.env, AUTH_CONFIG: JSON.stringify(f.cfg) }, stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "", stderr = "";
  cp.stdout.on("data", (chunk) => { stdout += chunk; }); cp.stderr.on("data", (chunk) => { stderr += chunk; });
  await new Promise<void>((resolve, reject) => { cp.on("error", reject); cp.on("exit", (code) => code === 0 ? resolve() : reject(new Error(stderr))); });
  return JSON.parse(stdout);
}

test("separate processes reuse a pending code after its creator exits", async () => {
  const f = await fixture();
  try {
    const starts = await Promise.all([child(f, false), child(f, false)]);
    assert.equal(starts[0].user_code, starts[1].user_code); assert.equal(f.calls.starts, 1);
    f.calls.approved = true;
    const resumed = await child(f, true);
    assert.equal(resumed.status, "complete"); assert.equal(resumed.user_code, starts[0].user_code);
    assert.equal(f.calls.starts, 1);
  } finally { await f.close(); }
});

test("startup resumes a persisted attempt and recovers an abandoned filesystem lock", async () => {
  const f = await fixture(); const first = f.client();
  try {
    await first.deviceLogin(); await first.stopDevicePolling();
    const lock = join(f.store.stateHome, "auth-state.lock"); await mkdir(lock);
    const old = new Date(Date.now() - 60_000); await utimes(lock, old, old);
    f.calls.approved = true;
    const second = f.client(); await second.resumeDeviceLogin();
    await eventually(async () => Boolean(await second.session()));
    assert.equal(f.calls.starts, 1);
  } finally { await f.close(); }
});

test("transport and HTTP failures preserve the attempt and back off", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    f.calls.responses.push("disconnect", 503); f.calls.approved = true;
    const first = await auth.deviceLogin();
    const done = await auth.deviceLogin({ wait: true, timeout_ms: 5000 });
    assert.equal(done.status, "complete"); assert.equal(done.user_code, first.user_code);
    assert.equal(f.calls.starts, 1);
    assert.ok(f.calls.pollTimes[1]! - f.calls.pollTimes[0]! >= 950);
    assert.ok(f.calls.pollTimes[2]! - f.calls.pollTimes[1]! >= 1950);
  } finally { await f.close(); }
});

test("slow_down persists its five second increase and does not poll early", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    f.calls.responses.push("slow_down"); await auth.deviceLogin();
    await eventually(async () => (await f.states.load())!.interval_ms >= 5050);
    const state = (await f.states.load())!; assert.equal(state.interval_ms, 5050);
    await delay(150); assert.equal(f.calls.polls, 1);
    assert.ok(state.next_poll_at - f.calls.pollTimes[0]! >= 5000);
  } finally { await f.close(); }
});

for (const outcome of ["access_denied", "expired_token", "invalid_client"]) {
  test(`${outcome} survives a restart and requires an explicit retry`, async () => {
    const f = await fixture(); const auth = f.client();
    try {
      f.calls.responses.push(outcome); await auth.deviceLogin();
      await eventually(async () => (await f.states.load())?.status === "error");
      const second = f.client();
      await assert.rejects(second.deviceLogin(), (e: unknown) => e instanceof DeviceLoginError && e.code === outcome);
      assert.equal(f.calls.starts, 1);
      const retry = await second.deviceLogin({ restart: true }); assert.equal(retry.status, "pending");
      assert.equal(f.calls.starts, 2);
    } finally { await f.close(); }
  });
}

test("local expiry reports terminal status without silently replacing the code", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    await auth.deviceLogin(); await auth.stopDevicePolling();
    const state = (await f.states.load())!; state.expires_at = Date.now() - 1; await f.states.save(state);
    assert.equal((await auth.deviceLoginStatus())?.code, "expired_token");
    await assert.rejects(auth.deviceLogin(), (e: unknown) => e instanceof DeviceLoginError && e.code === "expired_token");
    assert.equal(f.calls.starts, 1);
  } finally { await f.close(); }
});

test("logout fences an in-flight approval and prevents later sign-in", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    f.calls.holdNext = true; await auth.deviceLogin();
    await eventually(async () => Boolean(f.calls.hold));
    await auth.logout(); f.calls.approved = true; f.calls.hold!();
    await delay(100); assert.equal(await auth.session(), null);
    assert.equal((await f.states.load())?.code, "cancelled");
    await assert.rejects(auth.deviceLogin(), DeviceLoginError);
  } finally { await f.close(); }
});

test("an in-flight approval cannot follow a profile switch", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    f.calls.holdNext = true; await auth.deviceLogin(); await eventually(async () => Boolean(f.calls.hold));
    f.cfg.activeProfileId = "other"; await auth.useProfile("other");
    f.calls.approved = true; f.calls.hold!(); await delay(100);
    assert.equal(await auth.session(), null); assert.equal(await f.store.load(), null);
  } finally { await f.close(); }
});

test("fresh existing sessions and temporary refresh errors never start device authorization", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    await f.store.save({ tokens: { access_token: "kept", refresh_token: "rt", expiry: new Date(Date.now() + 300_000).toISOString() }, oidc_authority: f.authority });
    assert.equal((await auth.deviceLogin()).status, "complete"); assert.equal(f.calls.starts, 0);
    const session = (await f.store.load())!; session.tokens.expiry = new Date(0).toISOString(); await f.store.save(session);
    f.calls.refreshFailure = true;
    await assert.rejects(auth.deviceLogin(), /refresh token failed/);
    assert.equal(f.calls.starts, 0); assert.ok(await f.store.load());
    f.calls.refreshFailure = false;
    const a = f.client(), b = f.client();
    const results = await Promise.all([a.accessToken(), b.accessToken()]);
    assert.ok(results.every((r) => r.token === "refreshed")); assert.equal(f.calls.refreshes, 2); // failed once, succeeded once
  } finally { await f.close(); }
});

test("state is isolated between users, profiles, issuers and clients", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    await auth.deviceLogin();
    for (const other of [new DeviceStateStore(SessionStore.forProfile(join(f.home, "other-user"), "test"), f.authority, f.cfg.oidcClientId),
      new DeviceStateStore(SessionStore.forProfile(f.home, "other-profile"), f.authority, f.cfg.oidcClientId),
      new DeviceStateStore(f.store, "http://another-issuer", f.cfg.oidcClientId),
      new DeviceStateStore(f.store, f.authority, "other-client")]) assert.equal(await other.load(), null);
  } finally { await f.close(); }
});

test("corrupt state fails clearly without starting another authorization", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    await auth.deviceLogin(); await auth.stopDevicePolling(); await writeFile(f.states.path, "broken");
    await assert.rejects(auth.deviceLogin(), /Cannot read authentication state/); assert.equal(f.calls.starts, 1);
  } finally { await f.close(); }
});

test("restart never replaces a live pending code", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    const first = await auth.deviceLogin();
    const retry = await auth.deviceLogin({ restart: true });
    assert.equal(retry.attempt_id, first.attempt_id); assert.equal(f.calls.starts, 1);
  } finally { await f.close(); }
});

test("a lost ownership guard rejects atomic state/session commits and removes temporary secrets", async () => {
  const f = await fixture(); const auth = f.client();
  try {
    await auth.deviceLogin(); await auth.stopDevicePolling();
    const before = await readFile(f.states.path, "utf8");
    const lost = () => { throw new Error("ownership lost"); };
    const state = (await f.states.load())!;
    await assert.rejects(f.states.save({ ...state, user_code: "WRONG" }, lost), /ownership lost/);
    await assert.rejects(f.store.save({ tokens: { access_token: "unsaved", expiry: new Date().toISOString() } }, lost), /ownership lost/);
    assert.equal(await readFile(f.states.path, "utf8"), before); assert.equal(await f.store.load(), null);
    const { readdir } = await import("node:fs/promises");
    assert.ok(!(await readdir(join(f.home, "profile-sessions", "test"))).some((name) => name.endsWith(".tmp")));
  } finally { await f.close(); }
});
