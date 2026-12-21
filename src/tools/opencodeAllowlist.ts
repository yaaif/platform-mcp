export const OPENCODE_CORE_TOOLS = [
  "yaaif_platform_list",
  "yaaif_platform_save",
  "yaaif_platform_export",
  "yaaif_platform_use",
  "yaaif_configure_check",
  "yaaif_login",
  "yaaif_login_device",
  "yaaif_logout",
  "yaaif_whoami",
  "yaaif_list_tenants",
  "yaaif_set_tenant",
  "yaaif_ensure_session",
  "yaaif_doctor",
  "yaaif_features",
  "yaaif_telemetry_get",
  "yaaif_telemetry_set",
  "yaaif_docs_search",
  "yaaif_docs_page",
  "yaaif_agent_spec_list",
  "yaaif_agent_spec_get",
  "yaaif_agent_spec_files_list",
  "yaaif_skill_list",
  "yaaif_skill_get",
  "yaaif_skill_file_tree",
  "yaaif_skill_read_file",
  "yaaif_skill_security",
  "yaaif_file_workflow_template",
  "yaaif_file_workflow_create",
  "yaaif_ops_correlate",
  "yaaif_ops_analyze",
  "yaaif_ops_telemetry",
  "yaaif_ops_session_get",
  "yaaif_ops_ambient_run_get",
  "yaaif_ops_diagnosis_list",
  "yaaif_ops_diagnosis_get",
  "yaaif_governance_capabilities",
  "yaaif_governance_inspect",
  "yaaif_governance_preview",
  "yaaif_governance_apply",
  "yaaif_governance_proposal_get",
  "yaaif_local_tools_list",
  "yaaif_local_tool_get",
  "yaaif_local_tools_catalog_overview",
  "yaaif_local_tool_call",
  "yaaif_dev_session_ensure",
] as const;

export type OpenCodeRouterSpec = {
  name: string;
  description: string;
  prefixes?: readonly string[];
  names?: readonly string[];
  actions?: Readonly<Record<string, string>>;
  aliases?: Readonly<Record<string, string>>;
};

export const OPENCODE_ROUTERS: readonly OpenCodeRouterSpec[] = [
  {
    name: "yaaif_migration",
    description: "Clone profiles, move profile bundles, and copy catalog resources between platforms.",
    names: [
      "yaaif_agent_copy",
      "yaaif_skill_copy",
      "yaaif_mcp_server_copy",
      "yaaif_ambient_workflow_copy",
      "yaaif_platform_bundle_export",
      "yaaif_platform_bundle_import",
      "yaaif_platform_clone",
      "yaaif_scenario_copy",
      "yaaif_catalog_copy",
      "yaaif_catalog_reconcile",
    ],
    actions: {
      yaaif_agent_copy: "agent_copy",
      yaaif_skill_copy: "skill_copy",
      yaaif_mcp_server_copy: "mcp_server_copy",
      yaaif_ambient_workflow_copy: "ambient_workflow_copy",
      yaaif_platform_bundle_export: "bundle_export",
      yaaif_platform_bundle_import: "bundle_import",
      yaaif_platform_clone: "profile_clone",
      yaaif_scenario_copy: "scenario_copy",
      yaaif_catalog_copy: "catalog_copy",
      yaaif_catalog_reconcile: "catalog_reconcile",
    },
  },
  {
    name: "yaaif_skills",
    description: "Author, inspect, validate, secure, and map tenant skills.",
    prefixes: ["yaaif_skill_"],
  },
  {
    name: "yaaif_scenarios",
    description: "Create and update Scenario drafts and inspect their coverage and readiness.",
    names: [
      "yaaif_agent_spec_create",
      "yaaif_agent_spec_update",
      "yaaif_agent_spec_coverage",
      "yaaif_agent_spec_readiness",
    ],
    actions: {
      yaaif_agent_spec_create: "create",
      yaaif_agent_spec_update: "update",
      yaaif_agent_spec_coverage: "coverage",
      yaaif_agent_spec_readiness: "readiness",
    },
  },
  {
    name: "yaaif_scenario_admin",
    description: "Manage Scenario requirements, slots, bindings, releases, evidence, revisions, and sync.",
    prefixes: ["yaaif_agent_spec_"],
  },
  {
    name: "yaaif_agents",
    description: "List, inspect, create, and update agent definitions.",
    prefixes: ["yaaif_agent_"],
  },
  {
    name: "yaaif_operations",
    actions: { yaaif_approval_task_status: "task_status" },
    description: "Investigate sessions and runs, record diagnoses, control ambient runs, and decide approval tasks.",
    prefixes: [
      "yaaif_ops_",
      "yaaif_ambient_run_",
      "yaaif_approval_inbox_",
      "yaaif_approval_task_",
    ],
  },
  {
    name: "yaaif_workflows",
    description: "Manage ambient agents, workflows, schedules, and run inspection.",
    prefixes: ["yaaif_ambient_", "yaaif_file_workflow_"],
    names: ["yaaif_list_ambient_workflows", "yaaif_trigger_ambient_workflow"],
    actions: {
      yaaif_list_ambient_workflows: "local_list",
      yaaif_trigger_ambient_workflow: "local_trigger",
    },
  },
  {
    name: "yaaif_deployments",
    description: "Inspect deployment settings and scaffold, create, deploy, update, register, and monitor MCP deployments.",
    names: ["yaaif_mcp_scaffold", "yaaif_mcp_link_or_create"],
    prefixes: [
      "yaaif_deployment_settings_",
      "yaaif_mcp_deployments_",
      "yaaif_mcp_deployment_",
    ],
    actions: {
      yaaif_mcp_scaffold: "scaffold",
      yaaif_mcp_link_or_create: "link_or_create",
      yaaif_deployment_settings_get: "settings_get",
      yaaif_deployment_settings_status: "settings_status",
    },
  },
  {
    name: "yaaif_credentials",
    description: "Manage external credentials and MCP credential profiles and mappings.",
    prefixes: ["yaaif_mcp_credential_", "yaaif_credential_"],
  },
  {
    name: "yaaif_mcp",
    description: "Inspect the tenant catalog and manage MCP servers, tools, and source synchronization.",
    prefixes: ["yaaif_mcp_"],
    names: ["yaaif_catalog_overview"],
    aliases: { yaaif_mcp_credential_mapping_upsert: "credential_mapping_upsert" },
    actions: {
      yaaif_catalog_overview: "catalog_overview",
    },
  },
  {
    name: "yaaif_api_keys",
    description: "Manage platform API keys and bind them to MCP deployments.",
    prefixes: ["yaaif_api_key_"],
  },
  {
    name: "yaaif_desktop",
    description: "Manage desktop workers, command MCP packages, installations, and skill mappings.",
    prefixes: ["yaaif_desktop_"],
  },
  {
    name: "yaaif_files",
    description: "List, read, generate, convert, transform, share, and version session files and artifacts.",
    prefixes: [
      "yaaif_session_files_",
      "yaaif_files_",
      "yaaif_file_",
    ],
    names: ["yaaif_generate_file", "yaaif_load_artifacts"],
    actions: {
      yaaif_files_list: "list",
      yaaif_files_search: "search",
      yaaif_generate_file: "generate_text",
      yaaif_load_artifacts: "load_artifacts",
      yaaif_session_files_list: "session_list",
    },
  },
  {
    name: "yaaif_plans",
    description: "Verify and dry-run plans and save, resume, and update execution checklists.",
    prefixes: ["yaaif_plan_"],
  },
  {
    name: "yaaif_wiki",
    description: "Inspect Wiki pages, graphs, Common Wiki status, proposals, and rebuild runs.",
    prefixes: ["yaaif_wiki_"],
  },
  {
    name: "yaaif_updates",
    description: "Inspect platform update status and release jobs.",
    prefixes: ["yaaif_platform_update_"],
  },
  {
    name: "yaaif_access",
    description: "Manage tenant users, roles, and approval strategies.",
    prefixes: ["yaaif_approval_strateg", "yaaif_roles_", "yaaif_user_"],
    actions: {
      yaaif_roles_list: "roles_list",
      yaaif_approval_strategies_list: "strategies_list",
      yaaif_approval_strategy_get: "strategy_get",
      yaaif_approval_strategy_bind_scenario: "strategy_bind_scenario",
      yaaif_approval_strategy_create: "strategy_create",
      yaaif_approval_strategy_update: "strategy_update",
      yaaif_approval_strategy_version_create: "strategy_version_create",
      yaaif_approval_strategy_publish: "strategy_publish",
    },
  },
] as const;

export const OPENCODE_TOOL_ALLOWLIST = [
  ...OPENCODE_CORE_TOOLS,
  ...OPENCODE_ROUTERS.map((router) => router.name),
  "yaaif_planning",
] as const;

export const OPENCODE_TOOL_ALLOWLIST_SET = new Set<string>(OPENCODE_TOOL_ALLOWLIST);
