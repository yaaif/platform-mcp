import { z } from "zod";
import type { RequestContext } from "../auth/context.js";
import type { AuthClient } from "../auth/oidc.js";
import { requestContext } from "../auth/context.js";
import type { ApiClient } from "../client/http.js";
import type { Config } from "../config.js";
import type { PlanExecutionStore } from "../lib/planExecution.js";
import type { TelemetryStore } from "../lib/telemetry.js";
import type { ProfileStore } from "../platform/profiles.js";

import type { PlanCallValidator, ToolHandler } from "./toolRegistry.js";

export type Ctx = {
  planValidators?: ReadonlyMap<string, PlanCallValidator>;
  readPlanRecovery?: (source: string, args: Record<string, unknown>, extra: Parameters<ToolHandler>[1]) => ReturnType<ToolHandler>;
  cfg: Config;
  auth: AuthClient;
  api: ApiClient;
  profiles: ProfileStore;
  plans: PlanExecutionStore;
  telemetry: TelemetryStore;
};

export async function authenticatedContext(ctx: Ctx) {
  const profile = ctx.cfg.activeProfileId;
  const origin = `${ctx.cfg.apiBaseUrl}|${ctx.cfg.agentBaseUrl}`;
  const { session } = await ctx.auth.accessToken();
  const expectedContext = requestContext(ctx.cfg, session);
  if (profile !== ctx.cfg.activeProfileId || origin !== expectedContext.origin ||
      (profile && session.profile_id && session.profile_id !== profile)) throw new Error("Active platform profile changed.");
  if (!expectedContext.subject || !expectedContext.tenant) throw new Error("Sign in and select a tenant first.");
  return { session, request: { expectedContext } };
}

export const reviewedScopeSchema = z.object({profile: z.string(), tenant: z.string(), origin: z.string()});

export function reviewedScope({profile, tenant, origin}: RequestContext) {
  return {profile, tenant, origin};
}

export async function pinnedRequestOptions(ctx: Ctx, expected?: z.infer<typeof reviewedScopeSchema>) {
  const {request} = await authenticatedContext(ctx);
  const {profile, tenant, origin} = request.expectedContext;
  if (expected && (expected.profile !== profile || expected.tenant !== tenant || expected.origin !== origin)) {
    throw new Error("Select the original platform and tenant before using this receipt.");
  }
  return request;
}
