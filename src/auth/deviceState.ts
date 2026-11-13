import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import type { SessionStore } from "./store.js";

export type DeviceState = {
  version: 1;
  attempt_id: string;
  status: "pending" | "complete" | "error";
  authority: string;
  client_id: string;
  profile_id?: string;
  auth_generation?: string;
  tenant_id?: string;
  verification_uri: string;
  user_code: string;
  expires_at: number;
  interval_ms: number;
  next_poll_at: number;
  device_code?: string;
  verifier?: string;
  code?: string;
};

export class DeviceLoginError extends Error {
  constructor(readonly code: string, readonly attempt_id: string, message: string) {
    super(message);
    this.name = "DeviceLoginError";
  }
}

/** One user-wide lock serializes profile migration, login, refresh, and issuer logout. */
export async function withAuthLock<T>(store: SessionStore, run: (assertOwned: () => void) => Promise<T>): Promise<T> {
  await mkdir(store.stateHome, { recursive: true, mode: 0o700 });
  let compromised = false;
  let release: (() => Promise<void>) | undefined;
  for (let attempt = 0; !release; attempt++) {
    try {
      release = await lockfile.lock(join(store.stateHome, "auth-state"), {
        realpath: false, stale: 30_000, update: 5_000, retries: 0,
        onCompromised: () => { compromised = true; },
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ELOCKED" || attempt >= 200) throw error;
      await new Promise((resolve) => setTimeout(resolve, Math.min(25 + attempt * 5, 100)));
    }
  }
  try {
    return await run(() => {
      if (compromised) throw new Error("Authentication state lock was lost; retry the call.");
    });
  } finally {
    await release().catch((error: unknown) => { if (!compromised) throw error; });
  }
}

export class DeviceStateStore {
  readonly path: string;
  constructor(readonly sessionStore: SessionStore, private readonly authority: string, private readonly clientId: string) {
    const key = createHash("sha256").update(JSON.stringify([authority.replace(/\/+$/, ""), clientId])).digest("hex").slice(0, 24);
    this.path = join(dirname(sessionStore.path), `device-login-${key}.json`);
  }
  async load(): Promise<DeviceState | null> {
    try {
      const value = JSON.parse(await readFile(this.path, "utf8")) as DeviceState;
      if (value.version !== 1 || typeof value.attempt_id !== "string" || !value.attempt_id
          || value.authority !== this.authority || value.client_id !== this.clientId
          || value.profile_id !== this.sessionStore.profileId
          || typeof value.verification_uri !== "string" || typeof value.user_code !== "string" || !["pending", "complete", "error"].includes(value.status)
          || !Number.isFinite(value.expires_at) || !Number.isFinite(value.interval_ms) || value.interval_ms <= 0 || !Number.isFinite(value.next_poll_at)
          || (value.status === "pending" && (!value.device_code || !value.verifier))) {
        throw new Error("invalid device login state");
      }
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error(`Cannot read authentication state at ${this.path}; check storage permissions and contents.`, { cause: error });
    }
  }
  async save(value: DeviceState, assertOwned: () => void = () => {}): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    try { assertOwned(); await rename(temp, this.path); }
    finally { await rm(temp, { force: true }); }
  }
}

export function finishDeviceState(state: DeviceState, code?: string): DeviceState {
  const { device_code: _deviceCode, verifier: _verifier, ...publicState } = state;
  return { ...publicState, status: code ? "error" : "complete", ...(code ? { code } : {}) };
}
