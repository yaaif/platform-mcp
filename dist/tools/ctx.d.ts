import { z } from "zod";
import type { RequestContext } from "../auth/context.js";
import type { AuthClient } from "../auth/oidc.js";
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
export declare function authenticatedContext(ctx: Ctx): Promise<{
    session: import("../auth/store.js").Session;
    request: {
        expectedContext: RequestContext;
    };
}>;
export declare const reviewedScopeSchema: z.ZodObject<{
    profile: z.ZodString;
    tenant: z.ZodString;
    origin: z.ZodString;
}, z.core.$strip>;
export declare function reviewedScope({ profile, tenant, origin }: RequestContext): {
    profile: string;
    tenant: string;
    origin: string;
};
export declare function pinnedRequestOptions(ctx: Ctx, expected?: z.infer<typeof reviewedScopeSchema>): Promise<{
    expectedContext: RequestContext;
}>;
