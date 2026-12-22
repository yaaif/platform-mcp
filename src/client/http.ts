import { requestContext, sameContext, type RequestContext } from "../auth/context.js";
import type { AuthClient } from "../auth/oidc.js";
import type { Config } from "../config.js";
import { encodeMultipart } from "../lib/toolPackageInspect.js";
import { yaaifFetch } from "./tls.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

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

function isTenantBootstrapPath(path: string): boolean {
  return (
    path.startsWith("/api/users/me/tenants") ||
    path.startsWith("/api/rbac/me") ||
    path.startsWith("/api/users/me/last-tenant") ||
    path.startsWith("/api/users/me/active-tenant")
  );
}

/** Grants are renewed this long before they expire. */
const GRANT_RENEWAL_MS = 60_000;

/**
 * The user and home tenant an access token was issued for. The platform checks
 * the signature; this only decides whether a tenant grant is needed.
 */
function tokenIdentity(token: string): { subject: string; tenant: string } | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")) as Record<string, unknown>;
    if (typeof claims.sub !== "string" || !claims.sub) return undefined;
    return { subject: claims.sub, tenant: typeof claims.platform_tenant_id === "string" ? claims.platform_tenant_id.trim() : "" };
  } catch {
    return undefined;
  }
}

const MAX_ERROR_TEXT = 500;

/**
 * Error bodies go straight into the model's context. A gateway error page or a
 * stack trace can be many kilobytes, so keep the start and say what was cut.
 */
export function boundedErrorText(text: string, max = MAX_ERROR_TEXT): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max)}… [truncated ${trimmed.length - max} chars]`;
}

/**
 * What to do about a refused call, for the model and through it the user.
 * Without it a model retries a 403 or resends the same oversized content.
 */
export function refusalHint(status: number): string {
  switch (status) {
    case 401:
      return "\nNext step: the platform did not accept the sign-in. Call yaaif_whoami; if it reports signed out, call yaaif_login_device and show the user the link and code.";
    case 403:
      return "\nNext step: do not retry or work around this. The user's role or the active tenant does not allow it. Check the tenant with yaaif_whoami, then tell the user which permission is missing (if named above) and that an administrator can add it to their role.";
    case 413:
      return "\nNext step: do not resend the same content. It is too large for one call; split it into smaller files or calls, or ask the user what to leave out.";
    default:
      return "";
  }
}

export class ApiContextChangedError extends Error {
  constructor() { super("Request identity, tenant, profile or platform changed before request dispatch"); }
}

/** Bounded machine-readable diagnostics alongside the existing HTTP message. */
export class ApiHttpError extends Error {
  readonly code?: string;
  readonly release?: { run_id: string; deployment_id: string; commit: string; operation_id?: string };
  readonly observedArtifact?: unknown;
  readonly currentMappings?: unknown[];
  readonly currentRevision?: number;
  readonly currentPublishedVersion?: number;
  readonly currentMapping?: unknown;
  readonly details: string[];
  readonly files: string[];
  constructor(message: string, readonly status: number, payload?: unknown) {
    super(message);
    const root = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const nested = root.error && typeof root.error === "object" ? root.error as Record<string, unknown> : root;
    const code = nested.error_code ?? nested.code ?? root.error_code ?? root.code;
    this.code = typeof code === "string" ? code.slice(0, 128) : undefined;
    if (this.code === "profile_revision_conflict") {
      if (Array.isArray(root.current_mappings)) this.currentMappings = root.current_mappings;
      if (typeof root.current_revision === "number") this.currentRevision = root.current_revision;
    }
    if (this.code === "publication_conflict" && typeof root.current_published_version === "number") this.currentPublishedVersion = root.current_published_version;
    if (this.code === "mapping_conflict") this.currentMapping = root.mapping;
    if (this.code === "artifact_conflict") this.observedArtifact = root.observed;
    if (this.code === "release_saved_apply_failed" && root.partial_success === true &&
        typeof root.run_id === "string" && typeof root.deployment_id === "string" && typeof root.commit === "string" &&
        [root.run_id, root.deployment_id].every(id => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) &&
        /^[0-9a-f]{40}$/.test(root.commit)) {
      this.release = { run_id: root.run_id, deployment_id: root.deployment_id, commit: root.commit, ...(typeof root.operation_id === "string" && {operation_id: root.operation_id}) };
    }
    const strings = (value: unknown, max: number) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 50).map(item => item.slice(0, max)) : [];
    this.details = strings(nested.details ?? root.details, 1000);
    this.files = strings(nested.files ?? root.files, 512);
  }
}

export class ApiClient {
  private grant?: { key: string; value: string; renewAt: number };

  constructor(
    readonly cfg: Config,
    private readonly auth: AuthClient,
    private readonly pinnedContext?: RequestContext,
  ) {}

  agentJSON<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    return this.doJSON<T>(this.cfg.agentBaseUrl, method, path, body, opts);
  }

  async connectAgentMCP(opts: ApiRequestOpts, signal?: AbortSignal): Promise<Client> {
    const endpoint = new URL(this.cfg.agentBaseUrl + "/api/mcp");
    const transport = new StreamableHTTPClientTransport(endpoint, {
      fetch: async (input, init) => {
        if (String(input) !== endpoint.href) throw new Error("Unexpected agent MCP endpoint");
        const auth = await this.authHeaders(endpoint.pathname, opts.expectedContext);
        const headers = new Headers(init?.headers);
        new Headers(opts.headers).forEach((value, key) => headers.set(key, value));
        headers.set("Authorization", auth.Authorization);
        headers.set("X-Tenant-ID", auth["X-Tenant-ID"]);
        if (auth["X-YAAIF-Tenant-Context"]) headers.set("X-YAAIF-Tenant-Context", auth["X-YAAIF-Tenant-Context"]);
        return yaaifFetch(input, {
          ...init, headers, streamResponse: true, timeoutMs: opts.timeoutMs, retryStaleSocket: false, retries: 0,
        });
      },
    });
    const client = new Client({ name: "yaaif-platform-mcp", version: "1.0.0" });
    try {
      await client.connect(transport, { signal });
      return client;
    } catch (error) {
      await client.close().catch(() => {});
      throw error;
    }
  }

  apiJSON<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    return this.doJSON<T>(this.cfg.apiBaseUrl, method, path, body, opts);
  }

  controlPlaneJSON<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    return this.doJSON<T>(
      this.cfg.controlPlaneBaseUrl,
      method,
      path,
      body,
      opts,
    );
  }

  approvalJSON<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    return this.doJSON<T>(this.cfg.approvalBaseUrl, method, path, body, opts);
  }

  /** Product docs are public. No bearer token or tenant header. */
  docsJSON<T = unknown>(
    method: string,
    path: string,
    opts?: ApiRequestOpts & {expectedDocsEndpoint?: string},
  ): Promise<T> {
    const endpoint = this.cfg.docsBaseUrl;
    if (opts?.expectedDocsEndpoint !== undefined && opts.expectedDocsEndpoint !== endpoint) {
      return Promise.reject(new Error("The active docs installation changed."));
    }
    return this.doPublicJSON<T>(endpoint, method, path, opts);
  }

  async apiText(path: string, maxBytes: number, opts?: ApiRequestOpts): Promise<{ text: string; truncated: boolean }> {
    const base = this.cfg.apiBaseUrl;
    const headers = await this.authHeaders(path, opts?.expectedContext);
    headers.Accept = "text/plain";
    const response = await yaaifFetch(`${base}${path}`, { method: "GET", headers });
    const reader = response.body?.getReader();
    const decoder = new TextDecoder();
    let remaining = response.ok ? maxBytes : MAX_ERROR_TEXT;
    let text = "";
    let truncated = false;
    if (reader) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) {
            text += decoder.decode();
            break;
          }
          text += decoder.decode(value.subarray(0, remaining), { stream: true });
          remaining -= value.byteLength;
          if (remaining < 0) {
            truncated = true;
            await reader.cancel();
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
    }
    if (!response.ok) {
      throw new ApiHttpError(`GET ${path} failed (${response.status}): ${text.trim()}${truncated ? "…" : ""}${refusalHint(response.status)}`, response.status);
    }
    return { text, truncated };
  }

  async apiBytes(path: string, maxBytes: number, opts?: ApiRequestOpts): Promise<Buffer> {
    return this.readBytes(this.cfg.apiBaseUrl, path, maxBytes, opts);
  }

  agentBytes(path: string, maxBytes: number, opts?: ApiRequestOpts): Promise<Buffer> {
    return this.readBytes(this.cfg.agentBaseUrl, path, maxBytes, opts);
  }

  private async readBytes(base: string, path: string, maxBytes: number, opts?: ApiRequestOpts): Promise<Buffer> {
    const headers = await this.authHeaders(path, opts?.expectedContext);
    headers.Accept = "application/octet-stream";
    const response = await yaaifFetch(`${base}${path}`, { method: "GET", headers, timeoutMs: opts?.timeoutMs });
    if (!response.ok) {
      await this.parseJSON("GET", path, response);
      throw new Error("Failed to download the file.");
    }
    const reader = response.body?.getReader();
    if (!reader) throw new Error("The file is empty.");
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) throw new Error("The file exceeds the download limit.");
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
    }
    return Buffer.concat(chunks, size);
  }

  apiForm<T = unknown>(
    method: string,
    path: string,
    fields: Record<string, string>,
    file: ApiFormFile,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    return this.doForm<T>(
      this.cfg.apiBaseUrl,
      method,
      path,
      fields,
      file,
      opts,
    );
  }

  private async authHeaders(
    path: string,
    expected: ApiRequestOpts["expectedContext"] = this.pinnedContext,
  ): Promise<Record<string, string>> {
    const { token, session } = await this.auth.accessToken();
    const current = requestContext(this.cfg, session);
    const tenantId = current.tenant;
    if (expected && !sameContext(expected, current)) {
      throw new ApiContextChangedError();
    }
    if (!tenantId && !isTenantBootstrapPath(path)) {
      throw new Error(
        "tenant not set; call yaaif_set_tenant (name/slug/uuid) or yaaif_ensure_session",
      );
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    if (tenantId) headers["X-Tenant-ID"] = tenantId;
    if (tenantId && !isTenantBootstrapPath(path)) {
      const grant = await this.tenantGrant(token, tenantId, headers);
      if (grant) headers["X-YAAIF-Tenant-Context"] = grant;
    }
    return headers;
  }

  /**
   * The signed grant the platform requires for any tenant other than the one in
   * the user's token. It checks the user's membership when it issues the grant.
   */
  private async tenantGrant(token: string, tenant: string, auth: Record<string, string>): Promise<string | undefined> {
    const identity = tokenIdentity(token);
    if (!identity || identity.tenant.toLowerCase() === tenant.toLowerCase()) return undefined;
    const key = JSON.stringify([this.cfg.apiBaseUrl, identity.subject, tenant]);
    if (this.grant?.key === key && Date.now() < this.grant.renewAt) return this.grant.value;
    const path = "/api/users/me/active-tenant";
    const issued = await this.parseJSON<{ tenant_id?: string; tenant_context?: string; expires_at?: string }>("POST", path,
      await yaaifFetch(`${this.cfg.apiBaseUrl}${path}`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ tenant_id: tenant, remember: false }),
      }));
    if (issued?.tenant_id !== tenant || !issued.tenant_context) {
      throw new Error("The platform did not authorize the selected tenant. Check it with yaaif_whoami and select one with yaaif_set_tenant.");
    }
    const renewAt = Date.parse(issued.expires_at ?? "") - GRANT_RENEWAL_MS;
    this.grant = Number.isFinite(renewAt) ? { key, value: issued.tenant_context, renewAt } : undefined;
    return issued.tenant_context;
  }

  private async doPublicJSON<T>(
    base: string,
    method: string,
    path: string,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    return this.parseJSON<T>(
      method,
      path,
      await yaaifFetch(`${base}${path.startsWith("/") ? path : `/${path}`}`, {
        method,
        headers: { Accept: "application/json" },
        timeoutMs: opts?.timeoutMs,
      }),
    );
  }

  private async doJSON<T>(
    base: string,
    method: string,
    path: string,
    body?: unknown,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    const headers = await this.authHeaders(path, opts?.expectedContext);
    let payload: string | undefined;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    // Authentication and tenant headers cannot be overridden by request options.
    const requestHeaders = new Headers(opts?.headers);
    for (const [key, value] of Object.entries(headers))
      requestHeaders.set(key, value);
    const response = await yaaifFetch(
      `${base}${path.startsWith("/") ? path : `/${path}`}`,
      {
        method,
        headers: requestHeaders,
        body: payload,
        timeoutMs: opts?.timeoutMs,
        retryStaleSocket: opts?.retryStaleSocket !== false && !requestHeaders.has("X-Governance-If-Match"),
      },
    );
    opts?.onResponse?.(response);
    return this.parseJSON<T>(method, path, response);
  }

  private async doForm<T>(
    base: string,
    method: string,
    path: string,
    fields: Record<string, string>,
    file: ApiFormFile,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    const headers = await this.authHeaders(path, opts?.expectedContext);
    const encoded = encodeMultipart(fields, {
      field: file.field || "file",
      filename: file.filename,
      body: file.body,
      contentType: file.contentType,
    });
    headers["Content-Type"] = encoded.contentType;
    return this.parseJSON<T>(
      method,
      path,
      await yaaifFetch(`${base}${path.startsWith("/") ? path : `/${path}`}`, {
        method,
        headers,
        body: encoded.buffer,
        timeoutMs: opts?.timeoutMs ?? 5 * 60 * 1000,
        retryStaleSocket: opts?.retryStaleSocket,
      }),
    );
  }

  private async parseJSON<T>(
    method: string,
    path: string,
    res: Response,
  ): Promise<T> {
    const text = await res.text();
    if (!res.ok) {
      let payload: unknown;
      if (text.length <= 256 * 1024) { try { payload = JSON.parse(text); } catch { /* Non-JSON gateway errors keep the bounded text message. */ } }
      throw new ApiHttpError(`${method} ${path} failed (${res.status}): ${boundedErrorText(text)}${refusalHint(res.status)}`, res.status, payload);
    }
    if (!text.trim() || res.status === 204) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(
        `${method} ${path} returned a non-JSON response (${res.status}): ${boundedErrorText(text, 200)}`,
      );
    }
  }
}
