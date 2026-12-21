export declare function portableScenarioSegments(segments: Record<string, unknown>[]): {
    segments: {
        segment_key: unknown;
        title: unknown;
        sort_order: unknown;
        status: string;
        body_md: unknown;
        payload: unknown;
    }[];
    excluded_evidence: string[];
    rebinding_required: {
        paths: string[];
        kind: string;
        draft_ref: string;
    }[];
};
