import { randomUUID } from "node:crypto";
import { z } from "zod";
import { pinnedRequestOptions, reviewedScope } from "./ctx.js";
import { ApiHttpError } from "../client/http.js";
import { clientToolCall } from "./opencodeRouters.js";
import { registerCheckedTool } from "./toolRegistry.js";
import { fail, ok } from "./helpers.js";
import { appendClampedLimit, MCP_TOOLS_MAX_PAGES, nextPageOffset } from "../lib/catalogLimits.js";
const lookupScope = z.object({ profile: z.string(), tenant: z.string(), origin: z.string() });
const invitationOperationID = z.string().guid().transform(value => value.toLowerCase());
const invitationReceipt = z.object({
    operation_id: invitationOperationID,
    tenant_id: z.string(),
    email: z.string().email(),
    role: z.string(),
    active: z.boolean(),
    state: z.enum(["preparing", "not_sent", "email_unknown", "email_accepted", "superseded"]),
    invitation_id: z.string().optional(),
    platform_user_id: z.string().optional(),
    resend_of: z.string().optional(),
});
function userLookupCall(ctx, scope, user) {
    const { profile, tenant, origin } = scope;
    return clientToolCall(ctx.cfg.client.id, "yaaif_user_get", { ...user, expected_scope: { profile, tenant, origin } });
}
function rejectedWrite(error) {
    return error instanceof ApiHttpError && error.status >= 400 && error.status < 500 && error.status !== 408;
}
function normalizeRole(value) {
    return value.trim().toUpperCase();
}
function checkUserSelector({ user_id, email }) {
    if ((!user_id && !email) || (email !== undefined && !email.trim()) || (user_id !== undefined && !user_id.trim())) {
        return "Supply a nonempty user_id or email.";
    }
}
class UserSelectionMismatch extends Error {
}
async function resolveTenantUser(ctx, request, user_id, email) {
    const id = user_id?.trim();
    const wantEmail = email?.trim().toLowerCase();
    if (id) {
        try {
            const user = await ctx.api.apiJSON("GET", `/api/users/${encodeURIComponent(id)}`, undefined, request);
            if (user?.id !== id || (wantEmail && user.email?.trim().toLowerCase() !== wantEmail)) {
                throw new UserSelectionMismatch("The selected user does not match the supplied ID and email.");
            }
            return user;
        }
        catch (error) {
            if (!(error instanceof ApiHttpError) || ![405, 501].includes(error.status))
                throw error;
        }
    }
    const params = new URLSearchParams({ limit: "200" });
    if (wantEmail)
        params.set("q", wantEmail);
    let offset = 0;
    let match;
    for (let i = 0; i < MCP_TOOLS_MAX_PAGES; i++) {
        params.set("offset", String(offset));
        const page = await ctx.api.apiJSON("GET", `/api/users?${params}`, undefined, request);
        if (!Array.isArray(page?.items))
            throw new Error("User list is incomplete.");
        for (const user of page.items) {
            if (id && user.id !== id)
                continue;
            if (wantEmail && user.email?.trim().toLowerCase() !== wantEmail)
                continue;
            if (!user.id?.trim() || (match && match.id !== user.id))
                throw new Error("User selection is ambiguous.");
            match = user;
        }
        if (id && match)
            return match;
        const next = nextPageOffset(page.pagination, offset, page.items.length, 200);
        if (next === null) {
            if (match)
                return match;
            throw new Error("No tenant user matches the supplied selectors.");
        }
        offset = next;
    }
    throw new Error("User list is incomplete at the page limit.");
}
export function registerUserTools(server, ctx) {
    server.registerTool("yaaif_roles_list", {
        description: "List tenant RBAC role names (ADMIN, EDITOR, DEVELOPER, VIEWER, CHAT_USER, plus custom roles). Requires users:read.",
        inputSchema: {},
    }, async () => {
        try {
            return ok("Listed roles.", { result: await ctx.api.apiJSON("GET", "/api/roles") });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_user_list", {
        description: "List tenant users (name, email, role, active). Requires users:read. Admins use this before yaaif_user_role_set.",
        inputSchema: {
            q: z.string().optional(),
            limit: z.number().optional(),
            active: z.boolean().optional(),
        },
    }, async ({ q, limit, active }) => {
        const params = new URLSearchParams();
        if (q)
            params.set("q", q);
        appendClampedLimit(params, limit);
        if (typeof active === "boolean")
            params.set("active", String(active));
        const path = `/api/users${params.size ? `?${params}` : ""}`;
        try {
            return ok("Listed users.", { result: await ctx.api.apiJSON("GET", path) });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_user_get", {
        description: "Get one tenant user by id or email. Requires users:read.",
        inputSchema: {
            user_id: z.string().optional(),
            email: z.string().optional(),
            expected_scope: lookupScope.optional(),
        },
    }, checkUserSelector, async ({ user_id, email, expected_scope }) => {
        try {
            const request = await pinnedRequestOptions(ctx);
            const { profile, tenant, origin } = request.expectedContext;
            if (expected_scope && (expected_scope.profile !== profile || expected_scope.tenant !== tenant || expected_scope.origin !== origin)) {
                return fail("Select the original platform and tenant before checking the user.", { code: "user_lookup_scope_changed" });
            }
            const { temporary_password, ...user } = await resolveTenantUser(ctx, request, user_id, email);
            return ok("Fetched user.", { user });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    registerCheckedTool(server, "yaaif_user_create", {
        description: "Create a Keycloak email/password user, generate a one-time password that must be reset on first login, then save the YAAIF tenant user. Set reveal_temporary_password=true only for an explicitly requested password handoff. Requires users:write. Granting ADMIN additionally requires the caller to be ADMIN and confirm_admin_grant=true. Downstream systems can call the same POST /api/users contract with a ymp- key scoped to users:write.",
        inputSchema: {
            name: z.string().trim().min(1),
            email: z.string().trim().email(),
            role: z.string().optional(),
            active: z.boolean().optional(),
            reveal_temporary_password: z.boolean().optional(),
            confirm_admin_grant: z.boolean().optional(),
        },
    }, ({ name, email, role, confirm_admin_grant }) => {
        if (!name.trim())
            return "name is required";
        if (!email.trim())
            return "email is required";
        if (normalizeRole(role ?? "") === "ADMIN" && !confirm_admin_grant) {
            return "Granting ADMIN requires confirm_admin_grant=true (caller must already be ADMIN).";
        }
    }, async ({ name, email, role, active, reveal_temporary_password }) => {
        const displayName = name.trim();
        const normalizedEmail = email.trim().toLowerCase();
        const targetRole = normalizeRole(role ?? "") || "VIEWER";
        const expectedActive = active ?? true;
        let scope;
        const unknown = (original, differing_fields) => fail("User creation could not be confirmed. Look up the exact email before retrying.", {
            outcome: "unknown", email: normalizedEmail, expected_role: targetRole, expected_active: expectedActive,
            ...(differing_fields && { differing_fields }),
            next_calls: [userLookupCall(ctx, original, { email: normalizedEmail })],
        });
        try {
            const request = await pinnedRequestOptions(ctx);
            scope = request.expectedContext;
            const { temporary_password, ...user } = await ctx.api.apiJSON("POST", "/api/users", {
                name: displayName,
                email: normalizedEmail,
                role: targetRole,
                active: expectedActive,
            }, { ...request, retryStaleSocket: false });
            const mismatches = [
                ...(!user.id?.trim() ? ["id"] : []),
                ...(user.email?.trim().toLowerCase() !== normalizedEmail ? ["email"] : []),
                ...(normalizeRole(user.role ?? "") !== targetRole ? ["role"] : []),
                ...(user.active !== expectedActive ? ["active"] : []),
            ];
            if (mismatches.length)
                return unknown(scope, mismatches);
            return ok(`Created ${user.email ?? normalizedEmail}. Keycloak requires a reset on first login.`, {
                user,
                ...(reveal_temporary_password === true && { temporary_password }),
                password_must_reset: user.password_must_reset ?? true,
            });
        }
        catch (error) {
            // Even malformed responses can contain a freshly issued password.
            if (!scope)
                return fail("Could not establish the platform and tenant for user creation.");
            if (rejectedWrite(error) && error instanceof ApiHttpError)
                return fail(`User creation was rejected (HTTP ${error.status}).`);
            return unknown(scope);
        }
    });
    server.registerTool("yaaif_user_invite_preview", {
        description: "Allocate an invitation operation ID and capture its installation and tenant before sending email.",
        annotations: { readOnlyHint: true },
        inputSchema: {},
    }, async () => {
        try {
            const { expectedContext } = await pinnedRequestOptions(ctx);
            return ok("Save this operation ID before sending the invitation.", {
                operation_id: randomUUID(), expected_scope: reviewedScope(expectedContext),
            });
        }
        catch {
            return fail("Could not establish the platform and tenant for the invitation.");
        }
    });
    server.registerTool("yaaif_user_invite_status", {
        description: "Read the recorded state of a Keycloak invitation by operation ID. Email acceptance records Keycloak's acknowledgment.",
        annotations: { readOnlyHint: true },
        inputSchema: { operation_id: invitationOperationID, expected_scope: lookupScope.optional() },
    }, async ({ operation_id, expected_scope }) => {
        try {
            const request = await pinnedRequestOptions(ctx, expected_scope);
            const saved = await ctx.api.apiJSON("GET", `/api/users/invite/operations/${operation_id}`, undefined, request);
            const receipt = invitationReceipt.safeParse(saved);
            if (!receipt.success || receipt.data.operation_id !== operation_id || receipt.data.tenant_id !== request.expectedContext.tenant) {
                return fail("The response does not match the requested invitation operation.");
            }
            return ok(`Invitation operation state is ${receipt.data.state}.`, receipt.data);
        }
        catch (error) {
            if (error instanceof ApiHttpError && error.status === 404) {
                return fail("No invitation operation was found. The email outcome remains unverified.", { operation_id, state: "unrecorded" });
            }
            return fail(String(error));
        }
    });
    registerCheckedTool(server, "yaaif_user_invite", {
        description: "Send a Keycloak setup email with confirm=true. Save an operation ID first. Resending an unknown outcome requires resend_of and confirm_resend=true.",
        inputSchema: {
            email: z.string().trim().email(),
            display_name: z.string().trim().min(1).optional(),
            role: z.string().optional(),
            active: z.boolean().optional(),
            confirm: z.literal(true),
            confirm_admin_grant: z.boolean().optional(),
            operation_id: invitationOperationID.optional(),
            expected_scope: lookupScope.optional(),
            resend_of: invitationOperationID.optional(),
            confirm_resend: z.boolean().optional(),
        },
    }, ({ role, confirm, confirm_admin_grant, operation_id, resend_of, confirm_resend }) => {
        if (confirm !== true)
            return "Review the recipient and confirm sending the invitation.";
        if (normalizeRole(role ?? "") === "ADMIN" && !confirm_admin_grant)
            return "Granting ADMIN requires confirm_admin_grant=true.";
        if (resend_of && (!confirm_resend || !operation_id || operation_id === resend_of)) {
            return "A resend requires explicit confirmation, the original operation ID, and a distinct new operation ID.";
        }
        if (confirm_resend && !resend_of)
            return "Supply the original invitation operation ID in resend_of.";
    }, async ({ email, display_name, role, active, operation_id = randomUUID(), expected_scope, resend_of, confirm_resend }) => {
        const recipient = email.trim().toLowerCase();
        const expectedRole = normalizeRole(role ?? "") || "VIEWER";
        const expectedActive = active ?? true;
        let scope;
        const unknown = (original) => fail("Keycloak's response could not be confirmed. Check the invitation operation before considering another send.", {
            outcome: "unknown", operation_id, email: recipient, expected_role: expectedRole, expected_active: expectedActive,
            next_calls: [clientToolCall(ctx.cfg.client.id, "yaaif_user_invite_status", { operation_id, expected_scope: reviewedScope(original) })],
        });
        try {
            const request = await pinnedRequestOptions(ctx, expected_scope);
            scope = request.expectedContext;
            const saved = await ctx.api.apiJSON("POST", "/api/users/invite/operations", {
                basics: { email: recipient, display_name, send_invitation_message: true },
                assignments: { platform_role: expectedRole, active: expectedActive },
                operation_id, resend_of, confirm_resend,
            }, { ...request, retryStaleSocket: false });
            const user = saved?.user;
            const invitation = saved?.invitation;
            const receipt = invitationReceipt.safeParse(saved?.operation);
            if (!user?.id || user.email?.trim().toLowerCase() !== recipient || normalizeRole(user.role ?? "") !== expectedRole ||
                user.active !== expectedActive || !invitation?.id || invitation.platform_user_id !== user.id ||
                invitation.tenant_id !== scope.tenant || invitation.email?.trim().toLowerCase() !== recipient ||
                !receipt.success || receipt.data.operation_id !== operation_id || receipt.data.tenant_id !== scope.tenant ||
                receipt.data.email !== recipient || receipt.data.role !== expectedRole || receipt.data.active !== expectedActive ||
                receipt.data.platform_user_id !== user.id || receipt.data.invitation_id !== invitation.id ||
                receipt.data.resend_of !== resend_of || receipt.data.state !== "email_accepted")
                return unknown(scope);
            return ok("Keycloak accepted the invitation email request.", {
                user_id: user.id, email: recipient, role: expectedRole, active: expectedActive, invitation_id: invitation.id,
                invitation_status: invitation.status, operation_id, state: receipt.data.state,
            });
        }
        catch (error) {
            if (!scope)
                return fail("Could not establish the platform and tenant for the invitation.");
            if (error instanceof ApiHttpError && [401, 403, 404].includes(error.status)) {
                return fail(`The invitation request was rejected (HTTP ${error.status}).`);
            }
            return unknown(scope);
        }
    });
    registerCheckedTool(server, "yaaif_user_role_set", {
        description: "Change a tenant user's platform role using the user ID and expected_role from a reviewed user_get. A changed user or role requires a fresh review. Granting ADMIN requires the caller to be ADMIN and confirm_admin_grant=true.",
        inputSchema: {
            user_id: z.string().trim().min(1),
            email: z.string().optional(),
            expected_role: z.string().trim().min(1),
            role: z.string().trim().min(1),
            confirm_admin_grant: z.boolean().optional(),
        },
    }, (args) => {
        const role = normalizeRole(args.role);
        if (!role)
            return "role is required";
        if (role === "ADMIN" && !args.confirm_admin_grant)
            return "Granting ADMIN requires confirm_admin_grant=true (caller must already be ADMIN).";
        if (!args.user_id?.trim() || !args.expected_role?.trim())
            return "Supply user_id and expected_role from the reviewed user.";
        return checkUserSelector(args);
    }, async ({ user_id, email, expected_role, role }) => {
        const targetRole = normalizeRole(role);
        let scope;
        let attempted = false;
        const conflict = (original) => fail("The reviewed user or role changed. Fetch the user before reviewing another change.", {
            code: "user_role_conflict", user_id,
            next_calls: [userLookupCall(ctx, original, { user_id })],
        });
        const unknown = (original) => fail("Could not verify the saved role. Fetch the user before retrying.", {
            outcome: "unknown", user_id, expected_role: targetRole,
            next_calls: [userLookupCall(ctx, original, { user_id })],
        });
        try {
            const request = await pinnedRequestOptions(ctx);
            scope = request.expectedContext;
            const current = await resolveTenantUser(ctx, request, user_id, email);
            const previousRole = normalizeRole(current.role ?? "");
            if (previousRole !== normalizeRole(expected_role))
                return conflict(scope);
            if (previousRole === targetRole) {
                return ok(`User already has role ${targetRole}.`, { user: current, unchanged: true });
            }
            const expectedEmail = current.email?.trim().toLowerCase();
            if (!expectedEmail)
                return fail("The reviewed user has no verified email.");
            attempted = true;
            const user = await ctx.api.apiJSON("PUT", `/api/users/${encodeURIComponent(user_id)}/role-reviewed`, { role: targetRole, expected_role: previousRole, expected_email: expectedEmail }, { ...request, retryStaleSocket: false });
            if (user?.id !== user_id || normalizeRole(user.role ?? "") !== targetRole) {
                return unknown(scope);
            }
            return ok(`Updated role for ${user.email ?? user_id} from ${previousRole} to ${targetRole}.`, {
                user, previous_role: previousRole,
            });
        }
        catch (e) {
            if (scope && (e instanceof UserSelectionMismatch || (e instanceof ApiHttpError && e.code === "user_role_conflict")))
                return conflict(scope);
            if (scope && attempted && !rejectedWrite(e))
                return unknown(scope);
            return fail(String(e));
        }
    });
}
