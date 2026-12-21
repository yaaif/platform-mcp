import { registerSkillSecurityTools } from "./registerSkillSecurity.js";
import { z } from "zod";
import { pinnedRequestOptions } from "./ctx.js";
import { fail, ok } from "./helpers.js";
import { appendClampedLimit, readMcpCatalog } from "../lib/catalogLimits.js";
import { extractSkillToolsFromMarkdown, isServerWildcardToken, verifyToolsAgainstCatalogs, } from "../lib/skillFrontmatter.js";
import { ensureDevSession, authoringSelection, } from "../lib/devSession.js";
const MUTATING_ACK_TOOLS = new Set([
    "skill_archive_or_delete",
    "skill_repo_ops",
    "skill_release_manager",
    "ambient_approval_delete",
    "session_state_delete",
]);
async function callLocal(ctx, localName, args, opts = {}) {
    const selection = await authoringSelection(ctx, opts);
    return ctx.api.agentJSON("POST", `/api/local-tools/${encodeURIComponent(localName)}/call`, {
        arguments: args ?? {},
        session_id: selection.session_id,
        agent_id: selection.agent_id,
        branch: opts.branch,
        allow_mutating: Boolean(opts.allow_mutating),
        resolve_workspace: opts.resolve_workspace,
    }, selection.request);
}
export function registerLocalTools(server, ctx) {
    registerSkillSecurityTools(server, ctx);
    server.registerTool("yaaif_local_tools_list", {
        description: "List agent-service built-in local tools (skill lifecycle, files, ambient trigger, state, approvals). Use when authoring SKILL.md tools: lists.",
        inputSchema: {
            family: z
                .enum(["skill", "files", "ambient", "approval", "state", "memory", "context_store", "client", "other"])
                .optional(),
            q: z.string().optional(),
            limit: z.number().optional(),
            offset: z.number().optional(),
            names_only: z.boolean().optional(),
        },
    }, async ({ family, q, limit, offset, names_only }) => {
        const params = new URLSearchParams();
        if (family)
            params.set("family", family);
        if (q)
            params.set("q", q);
        appendClampedLimit(params, limit);
        if (offset && offset >= 0)
            params.set("offset", String(offset));
        if (names_only)
            params.set("names_only", "true");
        const path = `/api/local-tools${params.size ? `?${params}` : ""}`;
        try {
            const result = await ctx.api.agentJSON("GET", path);
            return ok(`Listed ${result.count ?? 0} local tools.`, { result });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_local_tool_get", {
        description: "Get one local tool definition (name, description, input_schema, family).",
        inputSchema: { name: z.string() },
    }, async ({ name }) => {
        try {
            const tool = await ctx.api.agentJSON("GET", `/api/local-tools/${encodeURIComponent(name)}`);
            return ok(`Fetched local tool ${name}.`, { tool });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_local_tools_catalog_overview", {
        description: "Counts of local tools by family plus recommended skill-authoring tools.",
        inputSchema: {},
    }, async () => {
        try {
            const result = await ctx.api.agentJSON("GET", "/api/local-tools");
            const items = Array.isArray(result.items) ? result.items : [];
            const recommended = items.filter((i) => i.recommended_for_skill_authoring === true).map((i) => i.name);
            return ok("Local tools catalog overview.", {
                total: result.total ?? items.length,
                family_counts: result.family_counts ?? {},
                recommended_for_skill_authoring: recommended,
            });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_local_tool_call", {
        description: "Invoke an agent-service built-in local tool (not external MCP). Prefer for skill_validate_module, skill_develop, files_list, list_ambient_workflows, etc. High-impact tools require allow_mutating=true.",
        inputSchema: {
            name: z.string(),
            arguments: z.record(z.string(), z.unknown()).optional(),
            session_id: z.string().optional(),
            agent_id: z.string().optional(),
            branch: z.string().optional(),
            allow_mutating: z.boolean().optional(),
            resolve_workspace: z.boolean().optional(),
        },
    }, async ({ name, arguments: args, session_id, agent_id, branch, allow_mutating, resolve_workspace }) => {
        const toolName = name.trim();
        if (!toolName)
            return fail("name is required");
        if (MUTATING_ACK_TOOLS.has(toolName.toLowerCase()) && !allow_mutating) {
            return fail(`tool requires allow_mutating=true: ${toolName}`);
        }
        try {
            const result = await callLocal(ctx, toolName, args, {
                session_id,
                agent_id,
                branch,
                allow_mutating,
                resolve_workspace,
            });
            if (result?.is_error) {
                return fail(`Local tool ${toolName} returned an error.`, { result });
            }
            return ok(`Called local tool ${toolName}.`, { result });
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_dev_session_ensure", {
        description: `Create or reuse a ${ctx.cfg.client.label} authoring chat session for files_* / session_state_* local tools. Auto-picks default skills agent when agent_id omitted. Caches IDs for the active profile, user, and tenant.`,
        inputSchema: {
            session_id: z.string().optional(),
            agent_id: z.string().optional(),
            force_new: z.boolean().optional(),
        },
    }, async ({ session_id, agent_id, force_new }) => {
        try {
            const { request: _request, ...result } = await ensureDevSession(ctx, { session_id, agent_id, force_new });
            return ok(result.reused ? `Reusing ${ctx.cfg.client.label} dev session.` : `Created ${ctx.cfg.client.label} dev session.`, result);
        }
        catch (e) {
            return fail(String(e));
        }
    });
    server.registerTool("yaaif_skill_tools_check", {
        description: "Verify skill frontmatter tools / allowed-tools (or an explicit tools list) exist in local tools or external MCP catalog. Server wildcards require an exact tenant server name, slug or ID. Unresolved lookups are reported as unknown. Run before skill create.",
        inputSchema: {
            markdown: z.string().optional(),
            tools: z.array(z.string()).optional(),
        },
    }, async ({ markdown, tools }) => {
        try {
            let list = (tools ?? []).map((t) => t.trim()).filter(Boolean);
            if (!list.length && markdown) {
                list = extractSkillToolsFromMarkdown(markdown);
            }
            if (!list.length) {
                return fail("No tools found — pass markdown with frontmatter or tools[].");
            }
            const request = pinnedRequestOptions(ctx);
            const localCatalog = async () => {
                try {
                    const res = await ctx.api.agentJSON("GET", "/api/local-tools?names_only=true", undefined, await request);
                    const names = res.names ?? res.items?.map(item => String(item.name ?? ""));
                    if (!Array.isArray(names))
                        throw new Error("Missing local tool names");
                    return res.total !== undefined && names.length < res.total
                        ? { names, error: "Incomplete local tool catalog" } : { names };
                }
                catch (error) {
                    return { names: [], error: String(error) };
                }
            };
            const concrete = list.some(tool => !isServerWildcardToken(tool));
            const empty = { names: [] };
            const getPage = async (path) => ctx.api.agentJSON("GET", path, undefined, await request);
            const [local, external, servers] = await Promise.all([
                concrete ? localCatalog() : empty,
                concrete ? readMcpCatalog("tools", getPage) : empty,
                list.some(isServerWildcardToken) ? readMcpCatalog("servers", getPage) : empty,
            ]);
            const result = verifyToolsAgainstCatalogs(list, local, external, servers);
            void ctx.telemetry.increment(result.ok ? "skill_tools_check_ok" : "skill_tools_check_fail");
            return result.ok
                ? ok("All skill tools exist in local or MCP catalogs.", result)
                : fail("Some skill tools could not be verified.", result);
        }
        catch (e) {
            void ctx.telemetry.increment("skill_tools_check_fail");
            return fail(String(e));
        }
    });
    const alias = (tool, localName, description) => {
        server.registerTool(tool, {
            description,
            inputSchema: {
                arguments: z.record(z.string(), z.unknown()).optional(),
                session_id: z.string().optional(),
                agent_id: z.string().optional(),
                branch: z.string().optional(),
            },
        }, async (input) => {
            try {
                const result = await callLocal(ctx, localName, input.arguments ?? {}, {
                    session_id: input.session_id,
                    agent_id: input.agent_id,
                    branch: input.branch,
                    resolve_workspace: true,
                });
                if (result?.is_error) {
                    return fail(`Local tool ${localName} returned an error.`, { result });
                }
                return ok(`Called ${localName}.`, { result });
            }
            catch (e) {
                return fail(String(e));
            }
        });
    };
    alias("yaaif_skill_validate_module", "skill_validate_module", "Validate a skill module via platform local tool skill_validate_module.");
    alias("yaaif_skill_develop", "skill_develop", "Run platform skill_develop local tool.");
    alias("yaaif_skill_guided_draft", "skill_create_guided_draft", "Create a guided skill draft via skill_create_guided_draft.");
    alias("yaaif_skill_mcp_tool_catalog", "skill_mcp_tool_catalog", "List MCP tools for skill linking (skill_mcp_tool_catalog).");
    alias("yaaif_skill_update_module_files", "skill_update_module_files", "Create/update/delete skill module files via skill_update_module_files.");
    alias("yaaif_skill_edit_section", "skill_edit_section", "Edit a SKILL.md section via skill_edit_section.");
    alias("yaaif_list_ambient_workflows", "list_ambient_workflows", "List ambient workflows via platform local tool.");
    alias("yaaif_trigger_ambient_workflow", "trigger_ambient_workflow", "Trigger an ambient workflow via platform local tool.");
    alias("yaaif_files_list", "files_list", "List ingested files for the active authoring session (includes artifact_name/version when present). Call yaaif_dev_session_ensure first.");
    alias("yaaif_files_search", "files_search", "Search uploaded files by name/preview via files_search. Call yaaif_dev_session_ensure first.");
    alias("yaaif_file_load_context", "file_load_context", "Load extracted text via file_load_context. file_id may be a durable UUID or ADK artifact filename; pass version for a historical revision.");
    alias("yaaif_load_artifacts", "load_artifacts", "ADK-aligned artifact helper: list session/user: artifacts or load by filename/file_id (optional version). Prefer for human-readable names.");
    alias("yaaif_file_share_link", "file_share_link", "Mint a short-lived signed URL via file_share_link (when share links are enabled on the platform).");
    alias("yaaif_generate_file", "generate_file", "Create a downloadable file in the session via generate_file (returns file_id / artifact_name). Plain text/code only: use yaaif_file_generate for xlsx/docx/pptx/pdf.");
    alias("yaaif_file_generate", "file_generate", "Build a csv/tsv/xlsx/docx/pptx/md/html/pdf file from markdown, sheets, a slide outline, a table_ref of an uploaded document or an existing file_id (arguments: format, name, source, options). The platform writes the bytes; never pass base64.");
    alias("yaaif_file_convert", "file_convert", "Convert a file to another format via file_convert (csv⇄xlsx, md→docx/pptx/html/pdf, docx/xlsx/pptx→pdf, any document→md/txt). Arguments: file_id, to, name, options.");
    alias("yaaif_file_transform", "file_transform", "Edit/reshape a file via file_transform and save the result as a NEW file (arguments: file_id, operations[], output_name, sheet, format, mode). CSV/XLSX: select/drop/rename/filter/sort/dedupe/compute/group/join/append/split + xlsx cell edits; PDF: merge/extract_pages/delete_pages/rotate/split; DOCX/MD: replace_text/replace_section/delete_section/append.");
    alias("yaaif_file_fill_template", "file_fill_template", "Fill a docx/xlsx/md/txt template containing {{placeholders}} and {{#rows}}...{{/rows}} loops via file_fill_template (arguments: template_file_id, data, output_name, to_pdf).");
}
