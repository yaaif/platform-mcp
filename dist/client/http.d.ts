import { type RequestContext } from "../auth/context.js";
import type { AuthClient } from "../auth/oidc.js";
import type { Config } from "../config.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
export type ApiRequestOpts = {
    retryStaleSocket?: boolean;
    timeoutMs?: number;
    headers?: Record<string, string>;
    expectedContext?: RequestContext;
    onResponse?: (response: Response) => void;
};
export type ApiFormFile = {
    field?: string;
    filename: string;
    body: Buffer;
    contentType?: string;
};
/**
 * Error bodies go straight into the model's context. A gateway error page or a
 * stack trace can be many kilobytes, so keep the start and say what was cut.
 */
export declare function boundedErrorText(text: string, max?: number): string;
/**
 * What to do about a refused call, for the model and through it the user.
 * Without it a model retries a 403 or resends the same oversized content.
 */
export declare function refusalHint(status: number): string;
export declare class ApiContextChangedError extends Error {
    constructor();
}
/** Bounded machine-readable diagnostics alongside the existing HTTP message. */
export declare class ApiHttpError extends Error {
    readonly status: number;
    readonly code?: string;
    readonly release?: {
        run_id: string;
        deployment_id: string;
        commit: string;
        operation_id?: string;
    };
    readonly observedArtifact?: unknown;
    readonly currentMappings?: unknown[];
    readonly currentRevision?: number;
    readonly currentPublishedVersion?: number;
    readonly currentMapping?: unknown;
    readonly details: string[];
    readonly files: string[];
    constructor(message: string, status: number, payload?: unknown);
}
export declare class ApiClient {
    readonly cfg: Config;
    private readonly auth;
    private readonly pinnedContext?;
    private grant?;
    constructor(cfg: Config, auth: AuthClient, pinnedContext?: RequestContext | undefined);
    agentJSON<T = unknown>(method: string, path: string, body?: unknown, opts?: ApiRequestOpts): Promise<T>;
    connectAgentMCP(opts: ApiRequestOpts, signal?: AbortSignal): Promise<Client>;
    apiJSON<T = unknown>(method: string, path: string, body?: unknown, opts?: ApiRequestOpts): Promise<T>;
    controlPlaneJSON<T = unknown>(method: string, path: string, body?: unknown, opts?: ApiRequestOpts): Promise<T>;
    approvalJSON<T = unknown>(method: string, path: string, body?: unknown, opts?: ApiRequestOpts): Promise<T>;
    /** Product docs are public. No bearer token or tenant header. */
    docsJSON<T = unknown>(method: string, path: string, opts?: ApiRequestOpts & {
        expectedDocsEndpoint?: string;
    }): Promise<T>;
    apiText(path: string, maxBytes: number, opts?: ApiRequestOpts): Promise<{
        text: string;
        truncated: boolean;
    }>;
    apiBytes(path: string, maxBytes: number, opts?: ApiRequestOpts): Promise<Buffer>;
    agentBytes(path: string, maxBytes: number, opts?: ApiRequestOpts): Promise<Buffer>;
    private readBytes;
    apiForm<T = unknown>(method: string, path: string, fields: Record<string, string>, file: ApiFormFile, opts?: ApiRequestOpts): Promise<T>;
    private authHeaders;
    /**
     * The signed grant the platform requires for any tenant other than the one in
     * the user's token. It checks the user's membership when it issues the grant.
     */
    private tenantGrant;
    private doPublicJSON;
    private doJSON;
    private doForm;
    private parseJSON;
}
