import { type AmbientReviewOptions } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";
export type SkillCopyOptions = AmbientReviewOptions & {
    source: Runtime;
    destination: Runtime;
    skillId: string;
    newSkillId?: string;
    resumeToken?: string;
    recoverCreationId?: string;
    creationOperationId?: string;
    dryRun: boolean;
    confirm?: boolean;
    onCreated?: (destinationId?: string) => void;
};
export declare class SkillCopyInterrupted extends Error {
    readonly receipt: Record<string, unknown>;
    constructor(message: string, receipt: Record<string, unknown>);
}
type SkillMetadata = {
    created_at?: string;
    content_hash?: string;
    storage_key?: string;
    id?: string;
    name?: string;
    description?: string;
    instruction?: string;
    tools?: Array<string | {
        name: string;
    }>;
    allowed_tools?: string[];
    classification?: string;
    data_classification?: string;
    personal?: boolean;
    enabled?: boolean;
};
export declare function copySkill(options: SkillCopyOptions): Promise<{
    resume_token?: string | undefined;
    requires_scope_review?: boolean | undefined;
    creation_operation_id?: string | undefined;
    files: {
        source: string;
        destination: string;
        source_sha256: string;
        sha256: string;
    }[];
    excluded: {
        path: string;
        reason: string;
    }[];
    total_bytes: number;
    mappings_copied: boolean;
    bindings_copied: boolean;
    data_classification: string;
    personal: boolean;
    review: import("./ambientCopyReview.js").AmbientReview;
    scope: {
        source: {
            profile_id: string;
            api_url: string;
            agent_url: string;
            tenant_id: string | undefined;
            skill_id: string;
        };
        destination: {
            profile_id: string;
            api_url: string;
            agent_url: string;
            tenant_id: string | undefined;
            skill_id: string;
        };
    };
    enabled: boolean;
    skill_id: string;
    new_skill_id: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    dry_run: boolean;
} | {
    verified_files: string[];
    created: {
        id: string;
        verified: {
            items: SkillMetadata[];
        };
    };
    files: {
        source: string;
        destination: string;
        source_sha256: string;
        sha256: string;
    }[];
    excluded: {
        path: string;
        reason: string;
    }[];
    total_bytes: number;
    mappings_copied: boolean;
    bindings_copied: boolean;
    data_classification: string;
    personal: boolean;
    review: import("./ambientCopyReview.js").AmbientReview;
    scope: {
        source: {
            profile_id: string;
            api_url: string;
            agent_url: string;
            tenant_id: string | undefined;
            skill_id: string;
        };
        destination: {
            profile_id: string;
            api_url: string;
            agent_url: string;
            tenant_id: string | undefined;
            skill_id: string;
        };
    };
    enabled: boolean;
    skill_id: string;
    new_skill_id: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    dry_run: boolean;
}>;
export {};
