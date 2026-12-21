import { sameContext } from "../auth/context.js";
import { authenticatedContext, type Ctx } from "../tools/ctx.js";

type Selection = { session_id?: string; agent_id?: string };

export async function authoringSelection(ctx: Ctx, explicit: Selection = {}) {
  const { session, request } = await authenticatedContext(ctx);
  const cached = sameContext(session.dev_session_context, request.expectedContext);
  const cachedSession = cached ? session.dev_session_id : undefined;
  const session_id = explicit.session_id?.trim() || cachedSession;
  const agent_id = explicit.agent_id?.trim() || (cached && session_id === cachedSession ? session.dev_agent_id : undefined);
  return { request, session_id, agent_id };
}

export async function ensureDevSession(ctx: Ctx, opts: Selection & { force_new?: boolean } = {}) {
  const selection = await authoringSelection(ctx, opts);
  if (!opts.force_new && selection.session_id) {
    return { request: selection.request, session_id: selection.session_id, agent_id: selection.agent_id || "", reused: true };
  }
  const result = await ctx.api.agentJSON<Selection & { tenant_id?: string }>("POST", "/api/local-tools/dev-session", {
    session_id: opts.session_id?.trim() || undefined,
    agent_id: opts.agent_id?.trim() || undefined,
  }, selection.request);
  if (result.tenant_id && result.tenant_id !== selection.request.expectedContext.tenant) {
    throw new Error("Authoring session belongs to another tenant.");
  }
  const session_id = result.session_id?.trim();
  if (!session_id) throw new Error("dev-session response missing session_id");
  const agent_id = result.agent_id?.trim() || opts.agent_id?.trim() || "";
  await ctx.auth.saveDevSession(selection.request.expectedContext, session_id, agent_id);
  return { request: selection.request, session_id, agent_id, reused: false };
}
