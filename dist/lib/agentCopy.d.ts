import { type AmbientReviewOptions } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";
export type AgentCopyOptions = AmbientReviewOptions & {
    source: Runtime;
    destination: Runtime;
    agentId: string;
    newName?: string;
    dryRun: boolean;
    confirm?: boolean;
    verifyDestinationId?: string;
    onCreated?: (destinationId?: string) => void;
};
type AgentDefinition = {
    id?: string;
    name?: string;
    description?: string;
    goal_prompt?: string;
    agent_type?: string;
    skill_ids?: string[];
    enabled?: boolean;
};
export declare class AgentCopyUnverified extends Error {
    readonly destinationId: string | undefined;
    constructor(destinationId: string | undefined, detail: string);
}
export declare function copyAgent(options: AgentCopyOptions): Promise<{
    review: import("./ambientCopyReview.js").AmbientReview;
    source_name: string;
    description: string;
    goal_prompt: string;
    agent_id: string;
    name: string;
    agent_type: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    required_skill_ids: string[];
    skill_mappings_copied: boolean;
    scenario_bindings_copied: boolean;
    enabled_for_review: boolean;
    dry_run: boolean;
} | {
    created: {
        id: string;
        verified: AgentDefinition;
    };
    review: import("./ambientCopyReview.js").AmbientReview;
    source_name: string;
    description: string;
    goal_prompt: string;
    agent_id: string;
    name: string;
    agent_type: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    required_skill_ids: string[];
    skill_mappings_copied: boolean;
    scenario_bindings_copied: boolean;
    enabled_for_review: boolean;
    dry_run: boolean;
}>;
export {};
