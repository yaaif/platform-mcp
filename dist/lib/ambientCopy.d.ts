import { differingTriggerRules, type FileTriggerTargets } from "./fileTriggerCopy.js";
import { type AmbientReviewOptions } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";
export type AmbientCopyOptions = AmbientReviewOptions & {
    source: Runtime;
    destination: Runtime;
    workflowId: string;
    newName?: string;
    ambientAgentId?: string;
    childWorkflowIds?: Record<string, string>;
    fileTriggerTargets?: FileTriggerTargets;
    callerAgentIds?: Record<string, string>;
    batchCallers?: ReadonlyMap<string, string | undefined>;
    operationId?: string;
    replayOnly?: boolean;
    batchWorkflows?: ReadonlyMap<string, string | undefined>;
    batchParents?: ReadonlyMap<string, string | undefined>;
    dryRun: boolean;
    confirm?: boolean;
    onCreated?: (destinationId?: string) => void;
};
type Workflow = {
    id?: string;
    ambient_agent_id?: string;
    creation_replayed?: boolean;
    name?: string;
    description?: string;
    data_classification?: string;
    enabled?: boolean;
    workflow_async_enabled?: boolean;
    workflow_async_override?: boolean;
    mode?: string;
    requires_approval?: boolean;
    mode_override?: string | null;
    requires_approval_override?: boolean | null;
    workflow_graph?: Record<string, unknown>;
    policy?: Record<string, unknown>;
    trigger_rules?: Array<Record<string, unknown>>;
};
type ChildBinding = {
    path: string;
    source_id: string;
    destination_id?: string;
    selected_for_copy: boolean;
};
export declare class WorkflowCopyUnverified extends Error {
    readonly operationId: string;
    readonly destinationId: string | undefined;
    readonly replayed: boolean;
    readonly differingFields: string[];
    readonly triggerDifferences: ReturnType<typeof differingTriggerRules>;
    get receipt(): {
        trigger_rule_differences?: {
            name: string;
            change: "missing" | "extra" | "changed";
        }[] | undefined;
        operation_id: string;
        destination_id: string | undefined;
        replayed: boolean;
        outcome: string;
        differing_fields: string[];
    };
    constructor(operationId: string, destinationId: string | undefined, cause: unknown, replayed?: boolean, differingFields?: string[], triggerDifferences?: ReturnType<typeof differingTriggerRules>);
}
export declare function copyAmbientWorkflow(options: AmbientCopyOptions): Promise<{
    workflow_id: string;
    name: string;
    ambient_agent_id: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    child_workflow_bindings: ChildBinding[];
    dependencies: string[];
    data_classification: string;
    disabled_for_review: boolean;
    workflow_async_enabled: boolean;
    requires_approval: boolean | null;
    requires_approval_override: boolean | null;
    run_history_copied: boolean;
    credentials_copied: boolean;
    depends_on?: {
        kind: string;
        id: string;
    } | undefined;
    review: import("./ambientCopyReview.js").AmbientReview;
    operation_id: string;
    file_trigger_bindings: {
        rule_key: string;
        source_filter: string;
        legacy: boolean;
        destination_id?: string;
        selected_for_copy: boolean;
        keep_text: boolean;
    }[];
    caller_agent_bindings: {
        path: string;
        source_id: string;
        destination_id: string | undefined;
        selected_for_copy: boolean;
    }[];
    mode: string | null;
    mode_override: string | null;
    dry_run: boolean;
} | {
    replayed: boolean;
    created: {
        id: string;
        verified: Workflow | {
            workflow: Workflow;
        };
    };
    workflow_id: string;
    name: string;
    ambient_agent_id: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    child_workflow_bindings: ChildBinding[];
    dependencies: string[];
    data_classification: string;
    disabled_for_review: boolean;
    workflow_async_enabled: boolean;
    requires_approval: boolean | null;
    requires_approval_override: boolean | null;
    run_history_copied: boolean;
    credentials_copied: boolean;
    depends_on?: {
        kind: string;
        id: string;
    } | undefined;
    review: import("./ambientCopyReview.js").AmbientReview;
    operation_id: string;
    file_trigger_bindings: {
        rule_key: string;
        source_filter: string;
        legacy: boolean;
        destination_id?: string;
        selected_for_copy: boolean;
        keep_text: boolean;
    }[];
    caller_agent_bindings: {
        path: string;
        source_id: string;
        destination_id: string | undefined;
        selected_for_copy: boolean;
    }[];
    mode: string | null;
    mode_override: string | null;
    dry_run: boolean;
}>;
export {};
