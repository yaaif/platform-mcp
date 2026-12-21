type TriggerRule = Record<string, unknown>;
export type FileTriggerTargets = Record<string, string | null>;
type FileTriggerBinding = {
    rule_key: string;
    source_filter: string;
    legacy: boolean;
    destination_id?: string;
    selected_for_copy: boolean;
    keep_text: boolean;
};
export declare function bindFileTriggers(workflowId: string, source: TriggerRule[], targets?: FileTriggerTargets, agents?: ReadonlyMap<string, string | undefined>): {
    rules: TriggerRule[];
    bindings: FileTriggerBinding[];
};
export declare function differingTriggerRules(expected: TriggerRule[], actual: TriggerRule[]): {
    name: string;
    change: "missing" | "extra" | "changed";
}[];
export {};
