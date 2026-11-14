import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
export class DeviceLoginError extends Error {
    code;
    attempt_id;
    constructor(code, attempt_id, message) {
        super(message);
        this.code = code;
        this.attempt_id = attempt_id;
        this.name = "DeviceLoginError";
    }
}
/** One user-wide lock serializes profile migration, login, refresh, and issuer logout. */
export async function withAuthLock(store, run) {
    await mkdir(store.stateHome, { recursive: true, mode: 0o700 });
    let compromised = false;
    let release;
    for (let attempt = 0; !release; attempt++) {
        try {
            release = await lockfile.lock(join(store.stateHome, "auth-state"), {
                realpath: false, stale: 30_000, update: 5_000, retries: 0,
                onCompromised: () => { compromised = true; },
            });
        }
        catch (error) {
            if (error.code !== "ELOCKED" || attempt >= 200)
                throw error;
            await new Promise((resolve) => setTimeout(resolve, Math.min(25 + attempt * 5, 100)));
        }
    }
    try {
        return await run(() => {
            if (compromised)
                throw new Error("Authentication state lock was lost; retry the call.");
        });
    }
    finally {
        await release().catch((error) => { if (!compromised)
            throw error; });
    }
}
export class DeviceStateStore {
    sessionStore;
    authority;
    clientId;
    path;
    constructor(sessionStore, authority, clientId) {
        this.sessionStore = sessionStore;
        this.authority = authority;
        this.clientId = clientId;
        const key = createHash("sha256").update(JSON.stringify([authority.replace(/\/+$/, ""), clientId])).digest("hex").slice(0, 24);
        this.path = join(dirname(sessionStore.path), `device-login-${key}.json`);
    }
    async load() {
        try {
            const value = JSON.parse(await readFile(this.path, "utf8"));
            if (value.version !== 1 || typeof value.attempt_id !== "string" || !value.attempt_id
                || value.authority !== this.authority || value.client_id !== this.clientId
                || value.profile_id !== this.sessionStore.profileId
                || typeof value.verification_uri !== "string" || typeof value.user_code !== "string" || !["pending", "complete", "error"].includes(value.status)
                || !Number.isFinite(value.expires_at) || !Number.isFinite(value.interval_ms) || value.interval_ms <= 0 || !Number.isFinite(value.next_poll_at)
                || (value.status === "pending" && (!value.device_code || !value.verifier))) {
                throw new Error("invalid device login state");
            }
            return value;
        }
        catch (error) {
            if (error.code === "ENOENT")
                return null;
            throw new Error(`Cannot read authentication state at ${this.path}; check storage permissions and contents.`, { cause: error });
        }
    }
    async save(value, assertOwned = () => { }) {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        const temp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
        await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
        try {
            assertOwned();
            await rename(temp, this.path);
        }
        finally {
            await rm(temp, { force: true });
        }
    }
}
export function finishDeviceState(state, code) {
    const { device_code: _deviceCode, verifier: _verifier, ...publicState } = state;
    return { ...publicState, status: code ? "error" : "complete", ...(code ? { code } : {}) };
}
