import { createHash } from "node:crypto";
// Release exports can come from older servers. Apply the tenant transfer rules
// to the snapshot before sending any segment content to the destination.
const sourceEvidence = new Set(["catalog_objects", "managed_objects", "unit_test_results", "integration_test_results", "traceability"]);
const referenceKinds = {
    tool_name: "mcp_tool", tool_names: "mcp_tool", tool_id: "mcp_tool", mcp_tool_id: "mcp_tool",
    worker_hint: "desktop_worker", worker_id: "desktop_worker", desktop_worker_id: "desktop_worker",
    server_id: "mcp_server", credential_ref: "credential", profile_names: "credential_profile", skill_name: "skill",
    ambient_workflow_id: "workflow", target_workflow_id: "workflow", child_workflow_id: "workflow",
    strategy_id: "approval_strategy", source_reference: "source_reference",
};
const sensitiveField = /password|passwd|api[_-]?key|(?:access|refresh|bearer)[_-]?token|private[_-]?key|(?:webhook|client)[_-]?secret|secret[_-]?key|^secret$|authorization|cookie|^token$/i;
const sensitiveValue = /-----BEGIN [A-Z ]*PRIVATE KEY-----|bearer [A-Za-z0-9._~-]{10,}|:\/\/[^ /:@]+:[^ /@]+@/i;
const opaqueId = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
function referenceKind(field) {
    return Object.hasOwn(referenceKinds, field) ? referenceKinds[field] : /^(.+)_ids?$/.exec(field)?.[1];
}
export function portableScenarioSegments(segments) {
    const rebinding = new Map();
    const excludedEvidence = [];
    function unbound(kind, value, path) {
        const draftRef = "unbound." + kind + "." + createHash("sha256").update(JSON.stringify([kind, value])).digest("hex").slice(0, 20);
        const entry = rebinding.get(draftRef) ?? { kind, draft_ref: draftRef, paths: new Set() };
        entry.paths.add(path);
        rebinding.set(draftRef, entry);
        return draftRef;
    }
    function walk(value, field, path, kind, local = false) {
        if (Array.isArray(value))
            return value.map((item, index) => walk(item, field, path + "/" + index, kind, local));
        if (value && typeof value === "object") {
            const row = value;
            return Object.fromEntries(Object.entries(row).map(([key, child]) => {
                const childPath = path + "/" + key;
                let childKind = referenceKind(key);
                const binding = (key === "from" || key === "from_alternates") && field !== "edges" && typeof row.to === "string";
                if (binding)
                    childKind = sensitiveField.test(String(row.to)) ? "authentication_binding" : referenceKind(String(row.to));
                if (key === "config" && row.type === "send_email")
                    childKind = "send_email";
                if (kind === "send_email" && ["to", "cc", "bcc", "reply_to"].includes(key))
                    childKind = "recipient";
                if (sensitiveField.test(key) && child != null && child !== "") {
                    throw new Error("Replace inline authentication material at " + childPath + " before copying.");
                }
                const graphLocal = (field === "nodes" && key === "id") ||
                    (field === "edges" && (key === "from" || key === "to"));
                return [key, walk(child, key, childPath, childKind, graphLocal)];
            }));
        }
        if (typeof value !== "string" || !value.trim())
            return value;
        if (sensitiveValue.test(value))
            throw new Error("Remove inline authentication material at " + path + " before copying.");
        const text = value.trim();
        if (field.endsWith("_json") || /^[{\[]/.test(text) && !text.startsWith("{{")) {
            let parsed;
            try {
                parsed = JSON.parse(text);
            }
            catch {
                if (field.endsWith("_json"))
                    throw new Error("Unreadable embedded configuration at " + path);
            }
            if (parsed && typeof parsed === "object")
                return JSON.stringify(walk(parsed, field, path));
        }
        if (local || /^(context\.|signal\.|trigger\.|\{\{|\$\{)/.test(text))
            return value;
        if (field === "from" || field === "from_alternates") {
            if (!text.startsWith("literal:"))
                return value;
            if (kind === "authentication_binding")
                throw new Error("Replace inline credential binding at " + path + " before copying.");
        }
        if (kind)
            return text.startsWith("literal:") ? "literal:" + unbound(kind, text.slice(8), path) : unbound(kind, text, path);
        return value.replace(opaqueId, id => unbound("unclassified_reference", id, path));
    }
    const portable = segments.map(segment => {
        const { segment_key, title, body_md, payload, sort_order } = segment;
        if (sourceEvidence.has(String(segment_key))) {
            excludedEvidence.push(String(segment_key));
            return { segment_key, title, sort_order, body_md: "", payload: {}, status: "draft" };
        }
        const path = "segment/" + segment_key;
        return { segment_key, title, sort_order, status: "draft",
            body_md: walk(body_md, "body_md", path + "/body_md"), payload: walk(payload, "payload", path + "/payload") };
    });
    return { segments: portable, excluded_evidence: excludedEvidence,
        rebinding_required: [...rebinding.values()].map(entry => ({ ...entry, paths: [...entry.paths].sort() })) };
}
