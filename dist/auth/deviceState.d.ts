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
export declare class DeviceLoginError extends Error {
    readonly code: string;
    readonly attempt_id: string;
    constructor(code: string, attempt_id: string, message: string);
}
/** One user-wide lock serializes profile migration, login, refresh, and issuer logout. */
export declare function withAuthLock<T>(store: SessionStore, run: (assertOwned: () => void) => Promise<T>): Promise<T>;
export declare class DeviceStateStore {
    readonly sessionStore: SessionStore;
    private readonly authority;
    private readonly clientId;
    readonly path: string;
    constructor(sessionStore: SessionStore, authority: string, clientId: string);
    load(): Promise<DeviceState | null>;
    save(value: DeviceState, assertOwned?: () => void): Promise<void>;
}
export declare function finishDeviceState(state: DeviceState, code?: string): DeviceState;
