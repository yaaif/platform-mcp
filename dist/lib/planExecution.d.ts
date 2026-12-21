export type PlanRecoveryCall = {
    name: string;
    arguments: Record<string, unknown>;
};
export type PlanExecStep = {
    id: string;
    revision?: number;
    tool: string;
    kind?: "tool" | "manual";
    arguments?: Record<string, unknown>;
    required_inputs?: string[];
    note?: string;
    claim_hash?: string;
    reconciliation_note?: string;
    recovery_calls?: PlanRecoveryCall[];
    dispatch_call?: PlanRecoveryCall & {
        required_inputs?: string[];
    };
    recovery_ids?: Record<string, string>;
    status: "claimed" | "reconciliation_required" | "pending" | "done" | "failed" | "skipped";
    result_ids?: Record<string, string>;
    error?: string;
    updated_at?: string;
};
export type PlanExecution = {
    definition_revision?: number;
    revision?: number;
    slug: string;
    plan_path?: string;
    tenant_id?: string;
    profile_id?: string;
    platform_origin?: string;
    spec_id?: string;
    spec_version?: number;
    created_at: string;
    updated_at: string;
    steps: PlanExecStep[];
};
export type PlanScope = {
    profile_id: string;
    tenant_id: string;
    platform_origin?: string;
};
export declare class PlanExecutionStore {
    readonly dir: string;
    constructor(stateHome: string);
    private scopeDir;
    private filename;
    private legacyPaths;
    save(plan: PlanExecution, scope: PlanScope, expectedRevision?: number): Promise<PlanExecution>;
    /** Apply a change to the latest checkpoint, including writes by other bridge processes. */
    modify(slug: string, scope: PlanScope, change: (current: PlanExecution | null) => PlanExecution): Promise<PlanExecution>;
    private withCheckpointLock;
    adoptLegacy(slug: string, scope: PlanScope, expectedRevision: number): Promise<PlanExecution | null>;
    get(slug: string, scope: PlanScope): Promise<PlanExecution | null>;
    private readScoped;
    list(scope: PlanScope): Promise<{
        slug: string;
        updated_at: string;
        pending: number;
        claimed: number;
        failed: number;
        reconciliation_required: number;
    }[]>;
    resumeHint(exec: PlanExecution): {
        complete: boolean;
        in_flight: {
            recovery_ids?: Record<string, string> | undefined;
            recovery_calls?: PlanRecoveryCall[] | undefined;
            step_id: string;
            expected_step_revision: number | undefined;
            claimed_at: string | undefined;
        }[];
        reconciliation_required: {
            recovery_ids?: Record<string, string> | undefined;
            recovery_calls?: PlanRecoveryCall[] | undefined;
            step_id: string;
            expected_step_revision: number | undefined;
            error: string | undefined;
        }[];
        next_step: {
            expected_step_revision: number;
            expected_spec_version?: number | undefined;
            id: string;
            revision?: number;
            tool: string;
            kind?: "tool" | "manual";
            arguments?: Record<string, unknown>;
            required_inputs?: string[];
            note?: string;
            claim_hash?: string;
            reconciliation_note?: string;
            recovery_calls?: PlanRecoveryCall[];
            dispatch_call?: PlanRecoveryCall & {
                required_inputs?: string[];
            };
            recovery_ids?: Record<string, string>;
            status: "claimed" | "reconciliation_required" | "pending" | "done" | "failed" | "skipped";
            result_ids?: Record<string, string>;
            error?: string;
            updated_at?: string;
        } | null;
        remaining: {
            expected_step_revision: number;
            expected_spec_version?: number | undefined;
            id: string;
            revision?: number;
            tool: string;
            kind?: "tool" | "manual";
            arguments?: Record<string, unknown>;
            required_inputs?: string[];
            note?: string;
            claim_hash?: string;
            reconciliation_note?: string;
            recovery_calls?: PlanRecoveryCall[];
            dispatch_call?: PlanRecoveryCall & {
                required_inputs?: string[];
            };
            recovery_ids?: Record<string, string>;
            status: "claimed" | "reconciliation_required" | "pending" | "done" | "failed" | "skipped";
            result_ids?: Record<string, string>;
            error?: string;
            updated_at?: string;
        }[];
        completed_count: number;
        total: number;
        result_ids_by_step: {
            [k: string]: Record<string, string>;
        };
        collected_ids: any;
    };
}
