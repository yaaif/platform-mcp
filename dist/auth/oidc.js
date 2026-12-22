import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import open from "open";
import { yaaifFetch } from "../client/tls.js";
import { renderLoginCallbackPage } from "./callbackPage.js";
import { beginLogin, readEpoch, revokeLogin } from "./epoch.js";
import { requestContext, sameContext } from "./context.js";
import { SessionStore } from "./store.js";
import { DeviceLoginError, DeviceStateStore, finishDeviceState, withAuthLock } from "./deviceState.js";
export { DeviceLoginError } from "./deviceState.js";
/** Browser sign-in needs a browser on this machine; OpenCode runs on a server. */
export class BrowserLoginUnavailableError extends Error {
    constructor(label) {
        super(`Browser sign-in is not available in ${label}. Call yaaif_login_device instead.`);
        this.name = "BrowserLoginUnavailableError";
    }
}
export function browserLoginAvailable(cfg) {
    return cfg.client?.id !== "opencode";
}
/**
 * Opens a URL in the local browser when there is one. A missing launcher
 * (no xdg-open in a container) fails the spawn with an "error" event that
 * would otherwise crash the MCP server.
 */
export function openInBrowser(url, onFail = () => { }) {
    void open(url)
        .then((child) => {
        child.on("error", onFail);
        // The `open` package vendors xdg-open, so a machine with no browser
        // still spawns a process. That process exits non-zero instead of
        // emitting "error", and it is unref'd, so the exit has to be observed
        // or the failure never reaches the caller.
        child.on("exit", (code, signal) => {
            if (signal || (typeof code === "number" && code !== 0)) {
                onFail(new Error(`browser launcher failed (${signal || code})`));
            }
        });
    })
        .catch(onFail);
}
/** The identity provider refused the refresh token itself (invalid_grant, revoked, expired). */
export class RefreshRejectedError extends Error {
    constructor(message) {
        super(message);
        this.name = "RefreshRejectedError";
    }
}
export class AuthTemporarilyUnavailableError extends Error {
    code = "auth_temporarily_unavailable";
}
export class ReauthRequiredError extends Error {
    code = "reauth_required";
    constructor(message) {
        super(message);
        this.name = "ReauthRequiredError";
    }
}
export class IssuerMismatchError extends Error {
    sessionAuthority;
    configAuthority;
    code = "issuer_mismatch";
    constructor(message, sessionAuthority, configAuthority) {
        super(message);
        this.sessionAuthority = sessionAuthority;
        this.configAuthority = configAuthority;
        this.name = "IssuerMismatchError";
    }
}
function b64url(buf) {
    return buf.toString("base64url");
}
function parseIdToken(idToken) {
    const parts = idToken.split(".");
    if (parts.length < 2)
        return {};
    try {
        const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
        return {
            subject: typeof payload.sub === "string" ? payload.sub : undefined,
            email: typeof payload.email === "string" ? payload.email : undefined,
            name: typeof payload.name === "string"
                ? payload.name
                : typeof payload.preferred_username === "string"
                    ? payload.preferred_username
                    : undefined,
        };
    }
    catch {
        return {};
    }
}
function tokenSetFromJson(raw, previousRefresh) {
    const expiresIn = typeof raw.expires_in === "number" ? raw.expires_in : 3600;
    return {
        access_token: String(raw.access_token ?? ""),
        refresh_token: String(raw.refresh_token ?? previousRefresh ?? ""),
        token_type: String(raw.token_type ?? "Bearer"),
        expiry: new Date(Date.now() + expiresIn * 1000).toISOString(),
        id_token: typeof raw.id_token === "string" ? raw.id_token : undefined,
    };
}
function normalizeAuthority(v) {
    return v.replace(/\/+$/, "").toLowerCase();
}
/** Make Keycloak device URLs openable in the user's browser (not host.docker.internal). */
function browserFacingVerificationUri(uri, authority, userCode) {
    const auth = authority.replace(/\/+$/, "");
    let raw = (uri || "").trim();
    if (!raw) {
        raw = userCode ? `${auth}/device?user_code=${encodeURIComponent(userCode)}` : `${auth}/device`;
    }
    try {
        const u = new URL(raw);
        if (u.hostname === "host.docker.internal" || u.hostname === "localhost") {
            u.hostname = "127.0.0.1";
        }
        if (userCode && !u.searchParams.get("user_code")) {
            u.searchParams.set("user_code", userCode);
        }
        return u.toString();
    }
    catch {
        return raw;
    }
}
export class DeviceLoginCancelledError extends Error {
    constructor() {
        super("device login cancelled or superseded");
        this.name = "DeviceLoginCancelledError";
    }
}
export class AuthClient {
    cfg;
    profileStore;
    deviceTimer;
    activeDevicePolls = new Set();
    deviceGeneration = 0;
    deviceScope;
    deviceAbort;
    /** Lower bound on the device poll interval in seconds (tests lower it). */
    minPollSec = 2;
    constructor(cfg, profileStore) {
        this.cfg = cfg;
        this.profileStore = profileStore;
    }
    /**
     * The session store of the active profile. Tools switch profiles by applying
     * one to cfg (platform_use, platform_save activate, ensure_session
     * profile_id, the CLI); the store follows cfg here so none of them can leave
     * sessions read from, or tokens saved to, the previous profile.
     */
    get store() {
        const active = this.cfg.activeProfileId;
        if (active && this.profileStore.profileId !== undefined && active !== this.profileStore.profileId) {
            this.switchStore(active);
        }
        return this.profileStore;
    }
    switchStore(profileId) {
        // A login still polling belongs to the previous profile: stop it, or its
        // failure, minutes later, would be the MCP's last words.
        this.stopDevicePolling();
        this.profileStore = SessionStore.forProfile(this.cfg.stateHome, profileId);
    }
    async useProfile(profileId) {
        // Selecting the profile already in use keeps a login in progress: agents
        // re-select it while the user is approving the code.
        if (profileId !== this.profileStore.profileId)
            this.switchStore(profileId);
        await this.profileStore.ensureHome(this.cfg.stateHome);
    }
    assertIssuerMatch(sess) {
        if (!sess?.tokens.access_token || !sess.oidc_authority)
            return;
        const sessionAuth = normalizeAuthority(sess.oidc_authority);
        const configAuth = normalizeAuthority(this.cfg.oidcAuthority);
        if (sessionAuth && configAuth && sessionAuth !== configAuth) {
            throw new IssuerMismatchError(`session was issued for ${sess.oidc_authority} but config points at ${this.cfg.oidcAuthority}; switch profile or login again`, sess.oidc_authority, this.cfg.oidcAuthority);
        }
    }
    async login() {
        if (!browserLoginAvailable(this.cfg))
            throw new BrowserLoginUnavailableError(this.cfg.client.label);
        const target = this.deviceTarget();
        target.authGeneration = await withAuthLock(target.store, (guard) => beginLogin(target.store.stateHome, target.authority, guard));
        await this.store.ensureHome(this.cfg.stateHome);
        const verifier = b64url(randomBytes(32));
        const challenge = b64url(createHash("sha256").update(verifier).digest());
        const state = b64url(randomBytes(24));
        const server = createServer();
        await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const port = server.address().port;
        const redirectUri = `http://127.0.0.1:${port}/callback`;
        const authUrl = new URL(`${this.cfg.oidcAuthority}/protocol/openid-connect/auth`);
        authUrl.searchParams.set("client_id", this.cfg.oidcClientId);
        authUrl.searchParams.set("response_type", "code");
        authUrl.searchParams.set("redirect_uri", redirectUri);
        authUrl.searchParams.set("scope", this.cfg.oidcScopes.join(" "));
        authUrl.searchParams.set("state", state);
        authUrl.searchParams.set("code_challenge", challenge);
        authUrl.searchParams.set("code_challenge_method", "S256");
        const authUrlStr = authUrl.toString();
        const code = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                server.close();
                reject(new Error(`login timed out waiting for browser callback. Open this URL manually: ${authUrlStr}`));
            }, 5 * 60 * 1000);
            server.on("request", (req, res) => {
                const url = new URL(req.url ?? "/", redirectUri);
                if (url.pathname !== "/callback") {
                    res.writeHead(404).end();
                    return;
                }
                const sendPage = (status, html) => {
                    res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
                    res.end(html);
                };
                if (url.searchParams.get("state") !== state) {
                    sendPage(400, renderLoginCallbackPage({
                        ok: false,
                        heading: "Sign-in could not be verified",
                        message: `The sign-in response did not match this login attempt. Start login again from ${this.cfg.client.label}.`,
                    }));
                    clearTimeout(timer);
                    reject(new Error("invalid oauth state"));
                    return;
                }
                const err = url.searchParams.get("error");
                if (err) {
                    sendPage(400, renderLoginCallbackPage({
                        ok: false,
                        heading: "Sign-in was not completed",
                        message: `The identity provider returned ${err}.`,
                    }));
                    clearTimeout(timer);
                    reject(new Error(`oauth error: ${err}`));
                    return;
                }
                const authCode = url.searchParams.get("code");
                if (!authCode) {
                    sendPage(400, renderLoginCallbackPage({
                        ok: false,
                        heading: "Sign-in was not completed",
                        message: "The authorization code was missing from the sign-in response.",
                    }));
                    clearTimeout(timer);
                    reject(new Error("missing authorization code"));
                    return;
                }
                sendPage(200, renderLoginCallbackPage({
                    ok: true,
                    heading: "You're signed in",
                    message: "Authentication finished successfully.",
                    detail: this.cfg.oidcAuthority,
                }));
                clearTimeout(timer);
                resolve(authCode);
                server.close();
            });
            openInBrowser(authUrlStr, (e) => {
                // Keep listening — user can open the URL manually.
                console.error(`Failed to open browser (${String(e)}). Open this URL: ${authUrlStr}`);
            });
        });
        const body = new URLSearchParams({
            grant_type: "authorization_code",
            code,
            redirect_uri: redirectUri,
            client_id: this.cfg.oidcClientId,
            code_verifier: verifier,
        });
        const tokenRes = await yaaifFetch(`${this.cfg.oidcAuthority}/protocol/openid-connect/token`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body,
        });
        const raw = (await tokenRes.json());
        if (!tokenRes.ok) {
            throw new Error(`token exchange failed (${tokenRes.status}): ${JSON.stringify(raw)}`);
        }
        const session = await withAuthLock(target.store, (guard) => this.persistTokens(raw, target, guard));
        return { session, auth_url: authUrlStr };
    }
    /**
     * OAuth 2.0 device authorization grant (headless / CI).
     * Requires Keycloak client attribute oauth2.device.authorization.grant.enabled=true.
     * Clients with pkce.code.challenge.method=S256 also require PKCE on device start + token poll.
     *
     * Default wait=false returns verification_uri/user_code immediately and polls in the
     * background so MCP hosts (OpenCode/Cursor) do not hit tool timeouts before the agent
     * can show the code. Pass wait=true for blocking CI flows.
     */
    deviceTarget() {
        const store = this.store; // synchronize a profile applied directly to cfg
        const scope = JSON.stringify([store.path, this.cfg.oidcAuthority, this.cfg.oidcClientId]);
        if (this.deviceScope && this.deviceScope !== scope)
            this.stopDevicePolling();
        this.deviceScope = scope;
        return { authority: this.cfg.oidcAuthority, clientId: this.cfg.oidcClientId,
            profileId: this.cfg.activeProfileId || undefined, tenantId: this.cfg.defaultTenantId || undefined, store };
    }
    /** Cancel immediately and resolve once outstanding polls have released their locks. */
    async stopDevicePolling() {
        this.deviceGeneration++;
        clearTimeout(this.deviceTimer);
        this.deviceTimer = undefined;
        this.deviceAbort?.abort();
        await Promise.all(this.activeDevicePolls);
    }
    /** Resume a persisted attempt without ever starting a new authorization. */
    async resumeDeviceLogin() {
        const target = this.deviceTarget();
        const state = await new DeviceStateStore(target.store, target.authority, target.clientId).load();
        if (state?.status === "pending")
            this.scheduleDevicePoll(target, state);
    }
    async deviceLoginStatus() {
        const target = this.deviceTarget();
        const state = await new DeviceStateStore(target.store, target.authority, target.clientId).load();
        if (!state || state.status === "complete")
            return undefined;
        if (state.status === "pending" && state.expires_at <= Date.now()) {
            return { status: "error", code: "expired_token", attempt_id: state.attempt_id, restart_required: true };
        }
        if (state.status === "pending")
            this.scheduleDevicePoll(target, state);
        return state.status === "pending"
            ? { status: "pending", attempt_id: state.attempt_id, verification_uri: state.verification_uri,
                user_code: state.user_code, expires_at: new Date(state.expires_at).toISOString(),
                retry_after_ms: Math.max(0, state.next_poll_at - Date.now()) }
            : { status: "error", code: state.code, attempt_id: state.attempt_id, restart_required: true };
    }
    async deviceLogin(opts = {}) {
        const target = this.deviceTarget();
        const generation = this.deviceGeneration;
        const stateStore = new DeviceStateStore(target.store, target.authority, target.clientId);
        const initial = await withAuthLock(target.store, async (checkLock) => {
            const assertOwned = () => {
                checkLock();
                this.deviceTarget();
                if (generation !== this.deviceGeneration)
                    throw new DeviceLoginCancelledError();
            };
            assertOwned();
            let state = await stateStore.load();
            // A completed background poll (possibly in another process) always wins.
            let session = await target.store.load();
            if (session?.tokens.access_token) {
                this.assertIssuerMatch(session);
                if (!(Date.parse(session.tokens.expiry) - Date.now() > 45_000)) {
                    try {
                        session = session.tokens.refresh_token ? await this.refresh(session, target, assertOwned) : null;
                    }
                    catch (error) {
                        if (!(error instanceof RefreshRejectedError))
                            throw new AuthTemporarilyUnavailableError(`token refresh temporarily failed; retry the call (${String(error)})`);
                        session = null;
                    }
                    if (!session) {
                        assertOwned();
                        await target.store.clear();
                    }
                }
                if (session) {
                    assertOwned();
                    return { session, state };
                }
            }
            const epoch = await readEpoch(target.store.stateHome, target.authority);
            if (state?.status === "pending" && epoch && (epoch.logged_out || epoch.generation !== state.auth_generation)) {
                state = finishDeviceState(state, "cancelled");
                await stateStore.save(state, assertOwned);
            }
            if (state?.status === "pending" && state.expires_at <= Date.now()) {
                state = finishDeviceState(state, "expired_token");
                assertOwned();
                await stateStore.save(state, assertOwned);
            }
            // restart applies only to terminal outcomes; it never replaces a live code.
            if (state?.status === "error" && !opts.restart)
                throw this.deviceError(state);
            if (state?.status !== "pending") {
                target.authGeneration = await beginLogin(target.store.stateHome, target.authority, assertOwned);
                const verifier = b64url(randomBytes(32));
                const response = await yaaifFetch(`${target.authority}/protocol/openid-connect/auth/device`, {
                    method: "POST", timeoutMs: 10_000, signal: AbortSignal.timeout(10_000), retryStaleSocket: false,
                    headers: { "Content-Type": "application/x-www-form-urlencoded" },
                    body: new URLSearchParams({ client_id: target.clientId, scope: this.cfg.oidcScopes.join(" "),
                        code_challenge: b64url(createHash("sha256").update(verifier).digest()), code_challenge_method: "S256" }),
                });
                const text = await response.text();
                let raw = {};
                try {
                    raw = JSON.parse(text);
                }
                catch { /* clear configuration error below */ }
                if (!response.ok || !raw.device_code || !raw.user_code || !(Number(raw.expires_in) > 0)) {
                    throw new Error(`device auth start failed (${response.status}) at ${target.authority}: check oidc_authority (a Keycloak realm URL such as https://<host>/auth/realms/yaaif) and device grant/PKCE configuration for ${target.clientId}.`);
                }
                const interval = Math.max(typeof raw.interval === "number" && raw.interval > 0 ? raw.interval : 5, this.minPollSec) * 1000;
                state = { version: 1, attempt_id: randomUUID(), status: "pending", authority: target.authority,
                    client_id: target.clientId, profile_id: target.profileId, auth_generation: target.authGeneration, tenant_id: target.tenantId,
                    device_code: String(raw.device_code), verifier, user_code: String(raw.user_code),
                    verification_uri: browserFacingVerificationUri(String(raw.verification_uri_complete ?? raw.verification_uri ?? ""), target.authority, String(raw.user_code)),
                    expires_at: Date.now() + Number(raw.expires_in) * 1000, interval_ms: interval, next_poll_at: Date.now() + interval };
                assertOwned();
                if (generation !== this.deviceGeneration)
                    throw new DeviceLoginCancelledError();
                await stateStore.save(state, assertOwned);
                if (browserLoginAvailable(this.cfg))
                    openInBrowser(state.verification_uri);
            }
            return { session: null, state };
        });
        if (initial.session)
            return { status: "complete", session: initial.session,
                ...(initial.state?.status === "complete" ? { attempt_id: initial.state.attempt_id,
                    user_code: initial.state.user_code, verification_uri: initial.state.verification_uri } : {}) };
        const state = initial.state;
        this.scheduleDevicePoll(target, state);
        if (opts.wait) {
            const until = Date.now() + Math.max(0, opts.timeout_ms ?? 300_000);
            do {
                if (generation !== this.deviceGeneration)
                    throw new DeviceLoginCancelledError();
                const current = await stateStore.load();
                if (current?.attempt_id !== state.attempt_id)
                    throw new DeviceLoginCancelledError();
                if (current?.status === "error")
                    throw this.deviceError(current);
                const session = await target.store.load();
                if (session?.tokens.access_token)
                    return { status: "complete", session,
                        verification_uri: state.verification_uri, user_code: state.user_code, attempt_id: state.attempt_id };
                if (Date.now() >= until)
                    break;
                await new Promise((r) => setTimeout(r, Math.min(25, Math.max(1, until - Date.now()))));
            } while (Date.now() <= until);
        }
        return { status: "pending", verification_uri: state.verification_uri, user_code: state.user_code,
            expires_at: new Date(state.expires_at).toISOString(), attempt_id: state.attempt_id,
            retry_after_ms: Math.max(0, state.next_poll_at - Date.now()) };
    }
    deviceError(state) {
        return new DeviceLoginError(state.code || "device_login_failed", state.attempt_id, `Device sign-in ended (${state.code}). Request a new code with restart=true only after the user asks to retry.`);
    }
    scheduleDevicePoll(target, state) {
        if (this.deviceTimer || state.status !== "pending")
            return;
        const generation = this.deviceGeneration;
        const timer = setTimeout(() => {
            this.deviceTarget();
            // Keep the timer marked occupied until this tick finishes.
            const poll = this.pollDeviceOnce(target, generation).then((next) => {
                if (this.deviceTimer === timer)
                    this.deviceTimer = undefined;
                if (generation === this.deviceGeneration && next?.status === "pending")
                    this.scheduleDevicePoll(target, next);
            }).catch((error) => {
                if (this.deviceTimer === timer)
                    this.deviceTimer = undefined;
                if (generation !== this.deviceGeneration)
                    return;
                if (error.code === "ELOCKED") {
                    this.scheduleDevicePoll(target, { ...state, next_poll_at: Date.now() + 1000 });
                    return;
                }
                console.error("Device sign-in could not access its persisted state; check storage/lock permissions.");
                // Surface the error on the next tool call; never replace its code.
            }).finally(() => {
                this.activeDevicePolls.delete(poll);
            });
            this.activeDevicePolls.add(poll);
        }, Math.max(1, Math.min(state.next_poll_at, state.expires_at) - Date.now()));
        this.deviceTimer = timer;
        timer.unref();
    }
    async pollDeviceOnce(target, generation) {
        const stateStore = new DeviceStateStore(target.store, target.authority, target.clientId);
        return withAuthLock(target.store, async (assertOwned) => {
            let state = await stateStore.load();
            if (!state || state.status !== "pending" || generation !== this.deviceGeneration)
                return null;
            const epoch = await readEpoch(target.store.stateHome, target.authority);
            if (epoch && (epoch.logged_out || epoch.generation !== state.auth_generation)) {
                state = finishDeviceState(state, "cancelled");
                await stateStore.save(state, assertOwned);
                return state;
            }
            if ((await target.store.load())?.tokens.access_token) {
                state = finishDeviceState(state);
                assertOwned();
                await stateStore.save(state, assertOwned);
                return state;
            }
            if (state.expires_at <= Date.now()) {
                state = finishDeviceState(state, "expired_token");
                assertOwned();
                await stateStore.save(state, assertOwned);
                return state;
            }
            if (state.next_poll_at > Date.now())
                return state;
            const abort = new AbortController();
            this.deviceAbort = abort;
            const timer = setTimeout(() => abort.abort(), Math.min(10_000, state.expires_at - Date.now()));
            let response;
            try {
                response = await yaaifFetch(`${target.authority}/protocol/openid-connect/token`, {
                    method: "POST", signal: abort.signal, retryStaleSocket: false,
                    headers: { "Content-Type": "application/x-www-form-urlencoded" },
                    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code",
                        device_code: state.device_code, client_id: target.clientId, code_verifier: state.verifier }),
                });
            }
            catch {
                if (generation !== this.deviceGeneration)
                    return null;
                state.interval_ms = Math.max(state.interval_ms * 2, 1000);
                state.next_poll_at = Date.now() + state.interval_ms;
                assertOwned();
                await stateStore.save(state, assertOwned);
                return state;
            }
            finally {
                clearTimeout(timer);
                if (this.deviceAbort === abort)
                    this.deviceAbort = undefined;
            }
            assertOwned();
            this.deviceTarget();
            if (generation !== this.deviceGeneration)
                return null;
            // A retryable HTTP failure says nothing about the validity of this code.
            if (response.status >= 500 || response.status === 429) {
                state.interval_ms = Math.max(state.interval_ms * 2, 1000);
            }
            else {
                let raw = {};
                try {
                    raw = await response.json();
                }
                catch { /* terminal malformed response */ }
                if (response.ok && typeof raw.access_token === "string" && raw.access_token) {
                    await this.persistTokens(raw, { ...target, tenantId: state.tenant_id, authGeneration: state.auth_generation }, () => {
                        assertOwned();
                        this.deviceTarget();
                        if (generation !== this.deviceGeneration)
                            throw new DeviceLoginCancelledError();
                    });
                    state = finishDeviceState(state);
                }
                else if (raw.error === "slow_down")
                    state.interval_ms += 5000;
                else if (raw.error !== "authorization_pending")
                    state = finishDeviceState(state, ["access_denied", "expired_token", "invalid_client", "invalid_grant"].includes(String(raw.error)) ? String(raw.error) : "device_login_failed");
            }
            state.next_poll_at = Date.now() + state.interval_ms;
            assertOwned();
            await stateStore.save(state, assertOwned);
            return state;
        });
    }
    async persistTokens(raw, target, assertOwned) {
        if (!target) {
            const captured = this.deviceTarget();
            return withAuthLock(captured.store, (guard) => this.persistTokens(raw, captured, guard));
        }
        const tokens = tokenSetFromJson(raw);
        const claims = tokens.id_token ? parseIdToken(tokens.id_token) : {};
        const session = {
            tokens,
            auth_generation: target.authGeneration,
            subject: claims.subject,
            email: claims.email,
            name: claims.name,
            tenant_id: target ? target.tenantId : this.cfg.defaultTenantId || undefined,
            profile_id: target ? target.profileId : this.cfg.activeProfileId || undefined,
            oidc_authority: target ? target.authority : this.cfg.oidcAuthority,
        };
        await (target?.store ?? this.store).save(session, assertOwned);
        return session;
    }
    async logout(opts = {}) {
        const sess = await this.store.load();
        let end_session_url;
        if (opts.endSession && sess?.tokens.id_token && sess.oidc_authority) {
            const u = new URL(`${sess.oidc_authority}/protocol/openid-connect/logout`);
            u.searchParams.set("id_token_hint", sess.tokens.id_token);
            end_session_url = u.toString();
            if (browserLoginAvailable(this.cfg))
                openInBrowser(end_session_url);
        }
        this.stopDevicePolling();
        const target = this.deviceTarget();
        await withAuthLock(target.store, async (assertOwned) => {
            const states = new DeviceStateStore(target.store, target.authority, target.clientId);
            assertOwned();
            await revokeLogin(target.store.stateHome, target.authority, assertOwned);
            // The epoch invalidates pending attempts even when their file is unreadable.
            const pending = await states.load().catch(() => null);
            if (pending)
                await states.save(finishDeviceState(pending, "cancelled"));
            await target.store.clear();
        });
        return { logged_out: true, end_session_url };
    }
    async session() {
        return this.store.load();
    }
    async setTenant(tenantId, tenantName) {
        return this.updateSession((session) => {
            if (requestContext(this.cfg, session).tenant !== tenantId.trim()) {
                delete session.dev_session_id;
                delete session.dev_agent_id;
                delete session.dev_session_context;
                delete session.tenant_name;
            }
            session.tenant_id = tenantId.trim();
            if (tenantName)
                session.tenant_name = tenantName.trim();
        });
    }
    async saveDevSession(expected, sessionId, agentId) {
        return this.updateSession(session => {
            session.dev_session_context = expected;
            session.dev_session_id = sessionId;
            session.dev_agent_id = agentId;
        }, expected);
    }
    async updateSession(update, expected) {
        const target = this.deviceTarget();
        return withAuthLock(target.store, async (assertOwned) => {
            const session = await target.store.load();
            if (!session?.tokens.access_token)
                throw new ReauthRequiredError("not authenticated; call yaaif_login_device");
            this.assertIssuerMatch(session);
            const check = () => {
                assertOwned();
                if (this.store.path !== target.store.path || (expected && !sameContext(expected, requestContext(this.cfg, session)))) {
                    throw new Error("Authoring context changed. Select the active tenant and retry.");
                }
            };
            check();
            update(session);
            await target.store.save(session, check);
            return session;
        });
    }
    async accessToken() {
        let sess = await this.store.load();
        if (!sess?.tokens.access_token)
            throw new ReauthRequiredError("not authenticated; call yaaif_login first");
        this.assertIssuerMatch(sess);
        const expiry = Date.parse(sess.tokens.expiry);
        if (Number.isFinite(expiry) && expiry - Date.now() > 45_000) {
            return { token: sess.tokens.access_token, session: sess };
        }
        sess = await this.refreshOnce(sess);
        return { token: sess.tokens.access_token, session: sess };
    }
    /**
     * OpenCode runs tool calls in parallel, so several can find the token expired
     * at once. Rotating refresh tokens only allow one use, so share one refresh.
     */
    refreshing = new Map();
    refreshOnce(sess) {
        const target = this.deviceTarget();
        const key = JSON.stringify([target.store.path, target.authority, target.clientId]);
        let pending = this.refreshing.get(key);
        if (!pending) {
            pending = this.refreshOrRecover(sess, target).finally(() => { this.refreshing.delete(key); });
            this.refreshing.set(key, pending);
        }
        return pending;
    }
    async refreshOrRecover(sess, target) {
        return withAuthLock(target.store, async (assertOwned) => {
            const current = await target.store.load();
            if (!current?.tokens.access_token)
                throw new ReauthRequiredError("not authenticated; call yaaif_login_device");
            this.assertIssuerMatch(current);
            if (Date.parse(current.tokens.expiry) - Date.now() > 45_000)
                return current;
            sess = current;
            if (!sess.tokens.refresh_token) {
                assertOwned();
                await target.store.clear();
                throw new ReauthRequiredError("access token expired and no refresh token; call yaaif_login_device");
            }
            const used = sess.tokens.refresh_token;
            try {
                return await this.refresh(sess, target, assertOwned);
            }
            catch (e) {
                if (!(e instanceof RefreshRejectedError)) {
                    // Network errors and 5xx say nothing about the refresh token. Keep the
                    // session so the next call can retry instead of forcing a full login.
                    throw new AuthTemporarilyUnavailableError(`token refresh temporarily failed; retry the call (${String(e)})`);
                }
                // Another MCP process may have rotated the token and saved it already.
                const latest = await target.store.load();
                const latestExpiry = Date.parse(latest?.tokens.expiry ?? "");
                if (latest?.tokens.access_token && latest.tokens.refresh_token !== used && latestExpiry - Date.now() > 45_000) {
                    return latest;
                }
                if (!latest || latest.tokens.refresh_token === used) {
                    assertOwned();
                    await target.store.clear();
                }
                throw new ReauthRequiredError(`token refresh failed; call yaaif_login_device (${String(e)})`);
            }
        });
    }
    async refresh(sess, target, assertOwned) {
        const authority = sess.oidc_authority || target.authority;
        const body = new URLSearchParams({
            grant_type: "refresh_token",
            refresh_token: sess.tokens.refresh_token ?? "",
            client_id: target.clientId,
        });
        const tokenRes = await yaaifFetch(`${authority}/protocol/openid-connect/token`, {
            method: "POST", signal: AbortSignal.timeout(10_000), timeoutMs: 10_000, retryStaleSocket: false,
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body,
        });
        const text = await tokenRes.text();
        let raw = {};
        try {
            raw = JSON.parse(text);
        }
        catch {
            // A proxy error page is not a verdict on the refresh token.
        }
        if (!tokenRes.ok) {
            const detail = `refresh token failed (${tokenRes.status}): ${text.trim().slice(0, 300)}`;
            throw tokenRes.status === 400 || tokenRes.status === 401 ? new RefreshRejectedError(detail) : new Error(detail);
        }
        if (typeof raw.access_token !== "string" || !raw.access_token)
            throw new Error("token refresh returned no access token");
        sess.tokens = tokenSetFromJson(raw, sess.tokens.refresh_token);
        if (sess.tokens.id_token) {
            const claims = parseIdToken(sess.tokens.id_token);
            sess.subject = claims.subject ?? sess.subject;
            sess.email = claims.email ?? sess.email;
            sess.name = claims.name ?? sess.name;
        }
        sess.oidc_authority = authority;
        sess.profile_id = target.profileId || sess.profile_id;
        assertOwned();
        await target.store.save(sess, assertOwned);
        return sess;
    }
}
