import type { Config } from "../config.js";
import type { Session } from "./store.js";

export type RequestContext = { subject: string; tenant: string; profile: string; origin: string };

export function requestContext(cfg: Config, session: Session): RequestContext {
  return {
    subject: session.subject || "",
    tenant: (session.tenant_id || cfg.defaultTenantId || "").trim(),
    profile: cfg.activeProfileId || session.profile_id || "default",
    origin: `${cfg.apiBaseUrl}|${cfg.agentBaseUrl}`,
  };
}

export function sameContext(a: RequestContext | undefined, b: RequestContext): boolean {
  return !!a && a.subject === b.subject && a.tenant === b.tenant && a.profile === b.profile && a.origin === b.origin;
}
