import { z } from "zod";
import { requestContext } from "../auth/context.js";
export async function authenticatedContext(ctx) {
    const profile = ctx.cfg.activeProfileId;
    const origin = `${ctx.cfg.apiBaseUrl}|${ctx.cfg.agentBaseUrl}`;
    const { session } = await ctx.auth.accessToken();
    const expectedContext = requestContext(ctx.cfg, session);
    if (profile !== ctx.cfg.activeProfileId || origin !== expectedContext.origin ||
        (profile && session.profile_id && session.profile_id !== profile))
        throw new Error("Active platform profile changed.");
    if (!expectedContext.subject || !expectedContext.tenant)
        throw new Error("Sign in and select a tenant first.");
    return { session, request: { expectedContext } };
}
export const reviewedScopeSchema = z.object({ profile: z.string(), tenant: z.string(), origin: z.string() });
export function reviewedScope({ profile, tenant, origin }) {
    return { profile, tenant, origin };
}
export async function pinnedRequestOptions(ctx, expected) {
    const { request } = await authenticatedContext(ctx);
    const { profile, tenant, origin } = request.expectedContext;
    if (expected && (expected.profile !== profile || expected.tenant !== tenant || expected.origin !== origin)) {
        throw new Error("Select the original platform and tenant before using this receipt.");
    }
    return request;
}
