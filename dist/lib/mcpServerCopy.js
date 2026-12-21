import { CATALOG_LIST_LIMIT_MAX, nextPageOffset } from "./catalogLimits.js";
import { ambientReview, requireAmbientReview } from "./ambientCopyReview.js";
export class McpServerCopyUnverified extends Error {
    destinationId;
    differingFields;
    constructor(destinationId, message, differingFields = []) {
        super(message);
        this.destinationId = destinationId;
        this.differingFields = differingFields;
    }
}
async function hasServerConflict(destination, name, endpoint) {
    for (const query of new Set([endpoint, name])) {
        let offset = 0;
        do {
            const path = `/api/mcp-tools/servers?q=${encodeURIComponent(query)}&limit=${CATALOG_LIST_LIMIT_MAX}&offset=${offset}`;
            const page = await destination.api.agentJSON("GET", path);
            if (!Array.isArray(page.items))
                throw new Error("Could not read the destination MCP catalog.");
            if (page.items.some(row => (row.server_name ?? row.name) === name || (row.target ?? row.endpoint) === endpoint))
                return true;
            offset = nextPageOffset(page.pagination, offset, page.items.length, CATALOG_LIST_LIMIT_MAX);
        } while (offset !== null);
    }
    return false;
}
export async function copyMcpServer(options) {
    const { source, destination, serverId, newName, newEndpoint, dryRun, confirm } = options;
    const sourceView = await source.api.agentJSON("GET", `/api/mcp-tools/servers/${encodeURIComponent(serverId)}`);
    const server = sourceView.server ?? sourceView;
    if (server.id !== serverId || !server.endpoint || !server.name)
        throw new Error(`MCP server not found: ${serverId}`);
    const name = newName?.trim() || server.name;
    const endpoint = newEndpoint?.trim() || server.endpoint;
    const conflict = !options.verifyDestinationId && await hasServerConflict(destination, name, endpoint);
    const profiles = await source.api.agentJSON("GET", `/api/mcp-tools/servers/${encodeURIComponent(serverId)}/credential-profiles`);
    if (!Array.isArray(profiles?.items))
        throw new Error("Could not read the source server's credential profiles.");
    const headerMappings = (server.header_mappings ?? []).map((mapping) => ({
        header_name: mapping.header_name ?? "",
        credential_key: mapping.credential_key ?? "token",
        ...(mapping.value_prefix ? { value_prefix: mapping.value_prefix } : {}),
    }));
    const definition = {
        name, endpoint, transport_type: server.transport_type ?? "STREAMABLE_HTTP",
        description: server.description?.trim() ?? "",
        ...(server.timeout_seconds !== undefined && { timeout_seconds: server.timeout_seconds }),
    };
    const profileNames = profiles.items.flatMap(profile => profile.profile_name ? [profile.profile_name] : []).sort();
    const review = ambientReview({
        scope: [source.cfg.activeProfileId, source.cfg.agentBaseUrl, options.sourceTenantId,
            destination.cfg.activeProfileId, destination.cfg.agentBaseUrl, options.destinationTenantId, serverId],
        source_name: server.name, source_endpoint: server.endpoint, ...definition,
        headers_to_rebind: headerMappings.slice().sort((a, b) => a.header_name.localeCompare(b.header_name)),
        credential_profiles_required: profileNames,
    });
    const preview = {
        ...definition, review,
        server_id: serverId,
        source_profile_id: source.cfg.activeProfileId,
        destination_profile_id: destination.cfg.activeProfileId,
        conflict,
        header_mappings: headerMappings,
        headers_to_rebind: headerMappings,
        credential_profiles_required: profileNames,
        credential_ids_copied: false,
        credential_mappings_copied: false,
        refresh_tools: false,
    };
    if (dryRun)
        return { dry_run: true, ...preview };
    if (!confirm)
        throw new Error("review the MCP server copy preview first, then rerun with --yes");
    if (conflict)
        throw new Error(`destination MCP server name or endpoint already exists: ${name} (${endpoint}); choose --new-name or --new-endpoint`);
    requireAmbientReview(review, options.expectedReview, "MCP server");
    let createdId = options.verifyDestinationId;
    if (!createdId) {
        const created = await destination.api.agentJSON("POST", "/api/mcp-tools/servers/create-only", definition, { retryStaleSocket: false });
        createdId = created?.id?.trim();
        options.onCreated?.(createdId);
        if (!createdId)
            throw new McpServerCopyUnverified(undefined, "MCP server creation returned no ID. Inspect the destination before retrying.");
    }
    let saved;
    try {
        const view = await destination.api.agentJSON("GET", `/api/mcp-tools/servers/${encodeURIComponent(createdId)}`);
        saved = "server" in view ? view.server : view;
    }
    catch {
        throw new McpServerCopyUnverified(createdId, "Could not read back the destination MCP server. Inspect the recorded ID before refreshing tools.");
    }
    const differences = [];
    if (saved?.id !== createdId)
        differences.push("id");
    for (const field of ["name", "endpoint", "transport_type"]) {
        if (saved?.[field] !== definition[field])
            differences.push(field);
    }
    if (definition.description && saved?.description !== definition.description)
        differences.push("description");
    if (definition.timeout_seconds !== undefined && saved?.timeout_seconds !== definition.timeout_seconds)
        differences.push("timeout_seconds");
    for (const field of ["headers", "header_mappings", "credential_bindings"]) {
        if (Object.keys(saved?.[field] ?? {}).length)
            differences.push(field);
    }
    if (saved?.oauth && saved.oauth.auth_type?.toLowerCase() !== "none")
        differences.push("oauth");
    if (differences.length)
        throw new McpServerCopyUnverified(createdId, "Destination MCP server readback differs in " + differences.join(", ") + ". Inspect the recorded ID before refreshing tools.", differences);
    const verified = { id: saved.id, name: saved.name, endpoint: saved.endpoint, transport_type: saved.transport_type,
        ...(definition.description && { description: saved.description }),
        ...(definition.timeout_seconds !== undefined && { timeout_seconds: saved.timeout_seconds }) };
    return { dry_run: false, ...preview, verified_existing: Boolean(options.verifyDestinationId),
        created: { id: createdId, verified, refresh_required: true } };
}
