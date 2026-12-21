const credentialActions = new Map([
    ["create", "yaaif_credential_create"],
    ["profile_upsert", "yaaif_mcp_credential_profile_upsert"],
]);
// Match the platform key formats also recognized by pkg/useraudit, plus common inline authentication.
const inlineCredential = /\b(?:sk-|ygw-|ymp-|dwk_)[A-Za-z0-9_-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bbearer [A-Za-z0-9._~-]{10,}|:\/\/[^ /:@]+:[^ /@]+@/i;
function isRecord(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
function secretField(key) {
    const normalized = key.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    if (normalized === "resume_token")
        return false; // Skill-copy content digest used to resume verification.
    return /(?:^|[_-])(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|secret[_-]?(?:access[_-]?)?key|authorization|cookie|plaintext_key)$/i.test(normalized);
}
/** Rebuild just the schema shape for a deferred credential map during dry-run. */
export function planValidationArguments(call) {
    const args = call.arguments ?? {};
    const name = call.tool.replace(/^YAA_F_/, "");
    const routed = name === "yaaif_credentials" && args.action === "create";
    if (!routed && name !== "yaaif_credential_create")
        return args;
    const path = routed ? "arguments.arguments.values" : "arguments.values";
    const input = routed ? args.arguments : args;
    if (!call.required_inputs?.includes(path) || !isRecord(input) || Object.hasOwn(input, "values"))
        return args;
    const shape = { ...input, values: {} };
    return routed ? { ...args, arguments: shape } : shape;
}
export function safePlanCall(call) {
    const required = new Set(call.required_inputs ?? []);
    let changed = false;
    const omitted = new Set();
    function remember(value) {
        if (typeof value === "string" && value)
            omitted.add(value);
        else if (Array.isArray(value) || isRecord(value))
            Object.values(value).forEach(remember);
    }
    function inspect(value, path, tool) {
        if (Array.isArray(value))
            return value.map((entry, i) => inspect(entry, path + "[" + i + "]"));
        if (!isRecord(value))
            return value;
        const direct = tool?.replace(/^YAA_F_/, "");
        const routedTool = direct === "yaaif_credentials" ? credentialActions.get(String(value.action)) : undefined;
        const nestedTool = typeof value.tool === "string" ? value.tool : undefined;
        const entries = [];
        for (const [key, item] of Object.entries(value)) {
            const field = path + "." + key;
            // Profile binding and injection maps contain field names, including names like "token".
            if (direct === "yaaif_mcp_credential_profile_upsert" &&
                ["credential_bindings", "arg_injection", "inject_all_tools"].includes(key)) {
                entries.push([key, item]);
                continue;
            }
            if (key === "reveal_temporary_password" && typeof item === "boolean") {
                entries.push([key, item]);
                continue;
            }
            const inline = typeof item === "string" && inlineCredential.test(item);
            const secretList = Array.isArray(item) && item.some(entry => typeof entry === "string" && inlineCredential.test(entry));
            if (inline || secretList || (direct === "yaaif_credential_create" && key === "values") || (key === "headers" && isRecord(item) && Object.keys(item).length > 0) || secretField(key) ||
                (key === "value" && typeof value.name === "string" && secretField(value.name))) {
                if (path.startsWith("arguments"))
                    required.add(field);
                remember(item);
                changed = true;
                continue;
            }
            const childTool = key === "arguments" ? (routedTool ?? nestedTool) : undefined;
            entries.push([key, inspect(item, field, childTool)]);
        }
        return Object.fromEntries(entries);
    }
    const args = inspect(call.arguments, "arguments", call.tool);
    const results = inspect(call.result_ids, "result_ids");
    const notes = ["note", "error", "reconciliation_note"].filter(field => {
        const value = call[field];
        return value && (inlineCredential.test(value) || [...omitted].some(secret => value.includes(secret)));
    });
    if (!changed && !notes.length)
        return call;
    const safe = { ...call, arguments: args, ...(results && { result_ids: results }),
        ...(required.size && { required_inputs: [...required].sort() }) };
    for (const field of notes)
        delete safe[field];
    return safe;
}
