export function requestContext(cfg, session) {
    return {
        subject: session.subject || "",
        tenant: (session.tenant_id || cfg.defaultTenantId || "").trim(),
        profile: cfg.activeProfileId || session.profile_id || "default",
        origin: `${cfg.apiBaseUrl}|${cfg.agentBaseUrl}`,
    };
}
export function sameContext(a, b) {
    return !!a && a.subject === b.subject && a.tenant === b.tenant && a.profile === b.profile && a.origin === b.origin;
}
