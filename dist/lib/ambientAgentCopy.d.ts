import { type AmbientReviewOptions } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";
export type AmbientAgentCopyOptions = AmbientReviewOptions & {
    source: Runtime;
    destination: Runtime;
    ambientAgentId: string;
    workflowAgentId?: string;
    verifyDestinationId?: string;
    batchParents?: ReadonlyMap<string, string | undefined>;
    dryRun: boolean;
    confirm?: boolean;
    onCreated?: (destinationId?: string) => void;
};
type AmbientAgent = {
    id?: string;
    agent_id?: string;
    name?: string;
    description?: string;
    mode?: string;
    enabled?: boolean;
    workflow_async_enabled?: boolean;
    workflow_async_override?: boolean;
    requires_approval?: boolean;
    max_runs_per_hour: number;
    max_tokens_per_day: number;
    max_tokens_per_run: number;
    policy?: Record<string, unknown>;
};
export declare class AmbientAgentCopyUnverified extends Error {
    readonly destinationId: string | undefined;
    readonly differingFields: string[];
    constructor(destinationId: string | undefined, message: string, differingFields?: string[]);
}
export declare function copyAmbientAgent(options: AmbientAgentCopyOptions): Promise<{
    triggers_copied: boolean;
    credentials_copied: boolean;
    max_runs_per_hour: number;
    max_tokens_per_day: number;
    max_tokens_per_run: number;
    ambient_agent_id: string;
    name: string;
    workflow_agent_id: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    enabled_for_review: boolean;
    workflow_async_enabled: boolean;
    requires_approval: boolean;
    depends_on?: {
        kind: string;
        id: string;
    } | undefined;
    review: import("./ambientCopyReview.js").AmbientReview;
    mode: string;
    dry_run: boolean;
} | {
    verified_existing: boolean;
    created: {
        id: string;
        verified: AmbientAgent | {
            ambient_agent: AmbientAgent;
        };
    };
    triggers_copied: boolean;
    credentials_copied: boolean;
    max_runs_per_hour: number;
    max_tokens_per_day: number;
    max_tokens_per_run: number;
    ambient_agent_id: string;
    name: string;
    workflow_agent_id: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    enabled_for_review: boolean;
    workflow_async_enabled: boolean;
    requires_approval: boolean;
    depends_on?: {
        kind: string;
        id: string;
    } | undefined;
    review: import("./ambientCopyReview.js").AmbientReview;
    mode: string;
    dry_run: boolean;
}>;
export {};
