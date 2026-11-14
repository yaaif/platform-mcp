export type AuthEpoch = {
    version: 1;
    generation: string;
    logged_out: boolean;
};
export declare function epochPath(home: string, authority: string): string;
export declare function readEpoch(home: string, authority?: string): Promise<AuthEpoch | null>;
export declare function sessionAllowed(home: string, session: {
    oidc_authority?: string;
    auth_generation?: string;
    tokens?: {
        access_token?: string;
    };
}): Promise<boolean>;
/** Called under the user auth lock only on an explicit new login. */
export declare function beginLogin(home: string, authority: string, guard: () => void): Promise<string | undefined>;
export declare function revokeLogin(home: string, authority: string, guard: () => void): Promise<void>;
