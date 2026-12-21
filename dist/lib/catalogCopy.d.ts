import type { FileTriggerTargets } from "./fileTriggerCopy.js";
import { type AmbientReview } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";
export type CatalogResources = {
    mcpServers?: string[];
    skills?: string[];
    agents?: string[];
    ambientAgents?: string[];
    workflows?: string[];
    scenarios?: string[];
};
type HeaderToRebind = {
    header_name: string;
    credential_key: string;
    value_prefix?: string;
};
type CatalogEntry = {
    kind: string;
    id: string;
    destination_id?: string;
    headers_to_rebind?: HeaderToRebind[];
};
type Resource = {
    kind: string;
    id: string;
};
type FailedResource = Resource & {
    outcome: string;
    detail: string;
    resume_token?: string;
    creation_operation_id?: string;
    destination_id?: string;
    operation_id?: string;
    destination_slug?: string;
};
export type CatalogReceipt = {
    source_profile_id: string;
    destination_profile_id: string;
    source_tenant_id: string;
    destination_tenant_id: string;
    source_origin?: string;
    destination_origin?: string;
    file_trigger_targets?: FileTriggerTargets;
    workflow_operation_ids?: Record<string, string>;
    skill_reviews?: Record<string, AmbientReview>;
    skill_creation_ids?: Record<string, string>;
    mcp_server_reviews?: Record<string, AmbientReview>;
    agent_reviews?: Record<string, AmbientReview>;
    ambient_reviews?: Record<string, AmbientReview>;
    scenario_reviews?: Record<string, AmbientReview>;
    scenario_revisions?: Record<string, number>;
    scenario_creation_ids?: Record<string, string>;
    applied: CatalogEntry[];
    failed_resource?: FailedResource;
    unresolved?: FailedResource[];
    skipped?: FailedResource[];
    unattempted?: Resource[];
};
export type CatalogCopyOptions = CatalogResources & {
    source: Runtime;
    destination: Runtime;
    sourceTenantId?: string;
    destinationTenantId?: string;
    resumeFrom?: CatalogReceipt;
    skipFailed?: string[];
    skillReviews?: Record<string, AmbientReview>;
    skillCreationIds?: Record<string, string>;
    mcpServerReviews?: Record<string, AmbientReview>;
    agentReviews?: Record<string, AmbientReview>;
    ambientReviews?: Record<string, AmbientReview>;
    scenarioReviews?: Record<string, AmbientReview>;
    scenarioRevisions?: Record<string, number>;
    scenarioCreationIds?: Record<string, string>;
    refreshUnattemptedScenarios?: string[];
    workflowOperationIds?: Record<string, string>;
    fileTriggerTargets?: FileTriggerTargets;
    callerAgentIds?: Record<string, string>;
    childWorkflowIds?: Record<string, string>;
    workflowAgentId?: string;
    ambientAgentId?: string;
    dryRun: boolean;
    confirm?: boolean;
};
export declare function prepareCatalogCopy(options: CatalogResources & Pick<CatalogCopyOptions, "skipFailed" | "skillReviews" | "mcpServerReviews" | "agentReviews" | "ambientReviews" | "scenarioReviews" | "scenarioRevisions" | "refreshUnattemptedScenarios" | "resumeFrom" | "dryRun" | "confirm">): {
    resources: {
        kind: string;
        id: string;
    }[];
    skillReviews: {
        [x: string]: AmbientReview;
    };
    mcpServerReviews: {
        [x: string]: AmbientReview;
    };
    agentReviews: {
        [x: string]: AmbientReview;
    };
    scenarioReviews: {
        [x: string]: AmbientReview;
    };
    revisions: Map<string, number>;
    refresh: Set<string>;
    unresolved: Map<string, FailedResource>;
    skipped: FailedResource[];
};
export declare function reconcileCatalogScenarios(receipt: CatalogReceipt, destination: Pick<Runtime, "cfg" | "api">, tenant: string, selected: string[]): Promise<{
    verified: CatalogEntry[];
    checks: {
        id: string;
        draft_state: string;
        destination_id?: string;
        detail?: string;
    }[];
    incomplete: boolean;
    resume_from: {
        applied: CatalogEntry[];
        failed_resource: FailedResource | undefined;
        unresolved: FailedResource[];
        source_profile_id: string;
        destination_profile_id: string;
        source_tenant_id: string;
        destination_tenant_id: string;
        source_origin?: string;
        destination_origin?: string;
        file_trigger_targets?: FileTriggerTargets;
        workflow_operation_ids?: Record<string, string>;
        skill_reviews?: Record<string, AmbientReview>;
        skill_creation_ids?: Record<string, string>;
        mcp_server_reviews?: Record<string, AmbientReview>;
        agent_reviews?: Record<string, AmbientReview>;
        ambient_reviews?: Record<string, AmbientReview>;
        scenario_reviews?: Record<string, AmbientReview>;
        scenario_revisions?: Record<string, number>;
        scenario_creation_ids?: Record<string, string>;
        skipped?: FailedResource[];
        unattempted?: Resource[];
    };
}>;
export declare function copyCatalog(options: CatalogCopyOptions): Promise<{
    skipped: FailedResource[];
    incomplete: boolean;
    file_trigger_targets: {
        [x: string]: string | null;
    };
    skill_reviews: {
        [x: string]: AmbientReview;
    };
    skill_creation_ids: {
        [x: string]: string;
    };
    mcp_server_reviews: {
        [x: string]: AmbientReview;
    };
    agent_reviews: {
        [x: string]: AmbientReview;
    };
    ambient_reviews: {
        [x: string]: AmbientReview;
    };
    workflow_operation_ids: {
        [x: string]: string;
    };
    scenario_reviews: {
        [x: string]: AmbientReview;
    };
    scenario_revisions: {
        [k: string]: number;
    };
    scenario_creation_ids: {
        [x: string]: string;
    };
    partial_success: boolean;
    applied: CatalogEntry[];
    failed_resource: {
        outcome: string;
        creation_operation_id?: string;
        destination_slug?: string;
        differing_fields?: string[] | undefined;
        trigger_rule_differences?: {
            name: string;
            change: "missing" | "extra" | "changed";
        }[] | undefined;
        operation_id?: string;
        destination_id: string | undefined;
        replayed?: boolean | undefined;
        detail: string;
        kind: string;
        id: string;
        resume_token?: string;
    };
    unresolved: FailedResource[];
    unattempted: Resource[];
    source_origin: string;
    destination_origin: string;
    source_profile_id: string;
    destination_profile_id: string;
    source_tenant_id: string | undefined;
    destination_tenant_id: string | undefined;
    dry_run: boolean;
} | {
    applied: CatalogEntry[];
    unresolved: FailedResource[];
    unattempted: Resource[];
    resources: Record<string, unknown>[];
    file_trigger_targets: {
        [x: string]: string | null;
    };
    skill_reviews: {
        [x: string]: AmbientReview;
    };
    skill_creation_ids: {
        [x: string]: string;
    };
    mcp_server_reviews: {
        [x: string]: AmbientReview;
    };
    agent_reviews: {
        [x: string]: AmbientReview;
    };
    ambient_reviews: {
        [x: string]: AmbientReview;
    };
    workflow_operation_ids: {
        [x: string]: string;
    };
    scenario_reviews: {
        [x: string]: AmbientReview;
    };
    scenario_revisions: {
        [k: string]: number;
    };
    scenario_creation_ids: {
        [x: string]: string;
    };
    conflicts: string[];
    dependency_order: string[];
    sessions_copied: boolean;
    credentials_copied: boolean;
    refreshed_scenarios?: string[] | undefined;
    resource_count: number;
    source_origin: string;
    destination_origin: string;
    source_profile_id: string;
    destination_profile_id: string;
    source_tenant_id: string | undefined;
    destination_tenant_id: string | undefined;
    skipped: FailedResource[];
    dry_run: boolean;
} | {
    unresolved: FailedResource[];
    unattempted: Resource[];
    failed_resource?: FailedResource | undefined;
    dry_run: boolean;
    applied: CatalogEntry[];
    incomplete: boolean;
    resources: Record<string, unknown>[];
    file_trigger_targets: {
        [x: string]: string | null;
    };
    skill_reviews: {
        [x: string]: AmbientReview;
    };
    skill_creation_ids: {
        [x: string]: string;
    };
    mcp_server_reviews: {
        [x: string]: AmbientReview;
    };
    agent_reviews: {
        [x: string]: AmbientReview;
    };
    ambient_reviews: {
        [x: string]: AmbientReview;
    };
    workflow_operation_ids: {
        [x: string]: string;
    };
    scenario_reviews: {
        [x: string]: AmbientReview;
    };
    scenario_revisions: {
        [k: string]: number;
    };
    scenario_creation_ids: {
        [x: string]: string;
    };
    conflicts: string[];
    dependency_order: string[];
    sessions_copied: boolean;
    credentials_copied: boolean;
    refreshed_scenarios?: string[] | undefined;
    resource_count: number;
    source_origin: string;
    destination_origin: string;
    source_profile_id: string;
    destination_profile_id: string;
    source_tenant_id: string | undefined;
    destination_tenant_id: string | undefined;
    skipped: FailedResource[];
}>;
export {};
