import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AuthClient } from "./oidc.js";
import { SessionStore } from "./store.js";
import { beginLogin, readEpoch } from "./epoch.js";
import { withAuthLock } from "./deviceState.js";
import { adoptIssuerSession } from "../platform/lockSession.js";
import { clientDescriptor, type Config } from "../config.js";

test("logout blocks legacy migration, sibling-profile adoption, and stale writes across restarts", async () => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-logout-epoch-"));
  const authority = "https://issuer.invalid/realms/yaaif";
  const active = SessionStore.forProfile(home, "active");
  const old = SessionStore.forProfile(home, "old");
  const session = { tokens: { access_token: "old", expiry: new Date(Date.now() + 300_000).toISOString() }, oidc_authority: authority };
  const cfg = { stateHome: home, activeProfileId: "active", oidcAuthority: authority, oidcClientId: "test", client: clientDescriptor("opencode") } as Config;
  try {
    await active.save({ ...session }); await old.save({ ...session });
    await new SessionStore(home).save({ ...session, profile_id: "active" });
    await new AuthClient(cfg, active).logout();
    assert.equal(await active.load(), null); assert.equal(await old.load(), null);
    assert.equal(await adoptIssuerSession(home, active, "active", authority), null);
    assert.equal(await active.migrateLegacySession(home), false);
    await assert.rejects(old.save({ ...session, profile_id: "old" }), /revoked/);
    const epoch = await readEpoch(home, authority); assert.equal(epoch?.logged_out, true);
    // A deliberate new login permits only new-generation credentials, not old copies.
    await withAuthLock(active, async (guard) => {
      const generation = await beginLogin(home, authority, guard);
      await active.save({ ...session, tokens: { ...session.tokens, access_token: "new" }, auth_generation: generation }, guard);
    });
    assert.equal((await active.load())?.tokens.access_token, "new");
    assert.equal(await old.load(), null);
    assert.equal(await new SessionStore(home).load(), null);
    await new AuthClient(cfg, active).logout();
    assert.equal(await adoptIssuerSession(home, active, "active", authority), null);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("logout does not invalidate another user's state or another issuer", async () => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-logout-isolation-"));
  const authority = "https://issuer.invalid/realms/yaaif";
  const cfg = { stateHome: home, activeProfileId: "active", oidcAuthority: authority, oidcClientId: "test", client: clientDescriptor("opencode") } as Config;
  const session = { tokens: { access_token: "kept", expiry: new Date(Date.now() + 300_000).toISOString() }, oidc_authority: authority };
  try {
    const otherUser = SessionStore.forProfile(join(home, "other-user"), "active");
    const otherIssuer = SessionStore.forProfile(home, "other-issuer");
    await otherUser.save({ ...session }); await otherIssuer.save({ ...session, oidc_authority: "https://other.invalid/realms/yaaif" });
    await new AuthClient(cfg, SessionStore.forProfile(home, "active")).logout();
    assert.ok(await otherUser.load()); assert.ok(await otherIssuer.load());
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("legacy JWT sessions without issuer metadata cannot bypass logout during migration", async () => {
  const home = await mkdtemp(join(tmpdir(), "yaaif-legacy-logout-"));
  const authority = "https://issuer.invalid/realms/yaaif";
  const payload = Buffer.from(JSON.stringify({ iss: authority, sub: "user", exp: Date.now() / 1000 + 300 })).toString("base64url");
  const cfg = { stateHome: home, activeProfileId: "active", oidcAuthority: authority, oidcClientId: "test", client: clientDescriptor("opencode") } as Config;
  try {
    await new SessionStore(home).save({ tokens: { access_token: `header.${payload}.signature`, expiry: new Date(Date.now() + 300_000).toISOString() }, profile_id: "active" });
    const active = SessionStore.forProfile(home, "active");
    await new AuthClient(cfg, active).logout();
    assert.equal(await active.migrateLegacySession(home), false);
    assert.equal(await new SessionStore(home).load(), null);
  } finally { await rm(home, { recursive: true, force: true }); }
});
