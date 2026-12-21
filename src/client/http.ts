import type { AuthClient } from "../auth/oidc.js";
import type { Config } from "../config.js";
import { encodeMultipart } from "../lib/toolPackageInspect.js";
import { yaaifFetch } from "./tls.js";

export type ApiRequestOpts = {
  timeoutMs?: number;
  retryStaleSocket?: boolean;
  headers?: Record<string, string>;
  expectedContext?: {
    subject: string;
    tenant: string;
    profile: string;
    origin: string;
  };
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

export class ApiContextChangedError extends Error {
  constructor() { super("Request identity, tenant, profile or platform changed before request dispatch"); }
}

/** Bounded machine-readable diagnostics alongside the existing HTTP message. */
export class ApiHttpError extends Error {
  readonly code?: string;
  readonly details: string[];
  readonly files: string[];
  constructor(message: string, readonly status: number, payload?: unknown) {
    super(message);
    const root = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
    const nested = root.error && typeof root.error === "object" ? root.error as Record<string, unknown> : root;
    const code = nested.error_code ?? nested.code ?? root.error_code ?? root.code;
    this.code = typeof code === "string" ? code.slice(0, 128) : undefined;
    const strings = (value: unknown, max: number) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").slice(0, 50).map(item => item.slice(0, max)) : [];
    this.details = strings(nested.details ?? root.details, 1000);
    this.files = strings(nested.files ?? root.files, 512);
  }
}

export class ApiClient {
  constructor(
    readonly cfg: Config,
    private readonly auth: AuthClient,
  ) {}

  agentJSON<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: ApiRequestOpts,
  ): Promise<T> {
    return this.doJSON<T>(this.cfg.agentBaseUrl, method, path, body, opts);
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
    opts?: ApiRequestOpts,
  ): Promise<T> {
    return this.doPublicJSON<T>(this.cfg.docsBaseUrl, method, path, opts);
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
    expected?: ApiRequestOpts["expectedContext"],
  ): Promise<Record<string, string>> {
    const { token, session } = await this.auth.accessToken();
    const tenantId = (
      session.tenant_id ||
      this.cfg.defaultTenantId ||
      ""
    ).trim();
    if (
      expected &&
      (session.subject !== expected.subject ||
        tenantId !== expected.tenant ||
        (this.cfg.activeProfileId || session.profile_id || "default") !==
          expected.profile ||
        `${this.cfg.apiBaseUrl}|${this.cfg.agentBaseUrl}` !== expected.origin)
    ) {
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
    return headers;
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
    const headers = await this.authHeaders(path);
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
      throw new ApiHttpError(`${method} ${path} failed (${res.status}): ${boundedErrorText(text)}`, res.status, payload);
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
