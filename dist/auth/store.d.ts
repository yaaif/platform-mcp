import type { RequestContext } from "./context.js";
export type TokenSet = {
    access_token: string;
    refresh_token?: string;
    token_type?: string;
    expiry: string;
    id_token?: string;
};
export type Session = {
    tokens: TokenSet;
    /** Issuer-wide logout generation; older profile copies stay invalid after a new login. */
    auth_generation?: string;
    tenant_id?: string;
    tenant_name?: string;
    subject?: string;
    email?: string;
    name?: string;
    /** Named platform profile used when tokens were issued. */
    profile_id?: string;
    /** OIDC authority / issuer URL at login time. */
    oidc_authority?: string;
    /** Short-lived authoring session for files_* / state local tools. */
    dev_session_id?: string;
    dev_session_context?: RequestContext;
    /** Optional agent id used with the authoring session. */
    dev_agent_id?: string;
};
export declare class SessionStore {
    readonly stateHome: string;
    readonly profileId?: string | undefined;
    readonly path: string;
    constructor(stateHome: string, profileId?: string | undefined);
    static forProfile(stateHome: string, profileId: string): SessionStore;
    ensureHome(stateHome: string): Promise<void>;
    load(): Promise<Session | null>;
    save(session: Session, assertOwned?: () => void): Promise<void>;
    clear(): Promise<void>;
    migrateLegacySession(stateHome: string): Promise<boolean>;
}
