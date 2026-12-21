type PlanCall = {
    tool: string;
    arguments?: Record<string, unknown>;
    required_inputs?: string[];
    result_ids?: Record<string, string>;
    note?: string;
    error?: string;
    reconciliation_note?: string;
};
/** Rebuild just the schema shape for a deferred credential map during dry-run. */
export declare function planValidationArguments(call: PlanCall): Record<string, unknown>;
export declare function safePlanCall<T extends PlanCall>(call: T): T;
export {};
