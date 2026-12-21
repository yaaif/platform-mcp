import { type AmbientReviewOptions } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";
export type ScenarioCopyOptions = AmbientReviewOptions & {
    source: Runtime;
    destination: Runtime;
    specId: string;
    revision?: number;
    newSlug?: string;
    expectedSlug?: string;
    verifyDestinationId?: string;
    creationOperationId?: string;
    recoverCreationId?: string;
    previewRecovery?: boolean;
    dryRun: boolean;
    confirm?: boolean;
    onCreated?: (destinationId?: string) => void;
};
export declare class ScenarioCopyUnverified extends Error {
    readonly destinationId: string | undefined;
    readonly differingFields: string[];
    constructor(destinationId: string | undefined, message: string, differingFields?: string[]);
}
type Row = Record<string, unknown>;
export declare function draftProjection(draft: Row): string;
export declare function validateScenarioCopy(dryRun: boolean, revision?: number, confirm?: boolean): "Invalid source Scenario revision." | "Pass the revision from the Scenario copy preview (--revision)." | "review the copy preview first, then rerun with --yes" | undefined;
export declare class ScenarioCreationUnconfirmed extends Error {
    readonly operationId: string;
    readonly slug?: string | undefined;
    readonly receiptState?: "not_recorded" | undefined;
    constructor(operationId: string, message: string, slug?: string | undefined, receiptState?: "not_recorded" | undefined);
}
type ScenarioDestination = Pick<Runtime, "api" | "cfg">;
export declare function recoverScenarioCreation(destination: ScenarioDestination, tenantId: string | undefined, slug: string, operationId: string, review: NonNullable<AmbientReviewOptions["expectedReview"]>): Promise<{
    creation_operation_id: string;
    destination_id: string;
    destination_slug: string;
    creation_state: string;
    draft_state: "unknown" | "present" | "matching" | "changed" | "missing";
    draft_verified: boolean;
}>;
export declare function copyScenario(options: ScenarioCopyOptions): Promise<{
    creation_operation_id: string;
    counts: {
        segments: number;
        requirements: number;
        slots: number;
    };
    excluded: string[];
    verify_destination_id?: string | undefined;
    review: import("./ambientCopyReview.js").AmbientReview;
    rebinding_required: {
        paths: string[];
        kind: string;
        draft_ref: string;
    }[];
    excluded_evidence: string[];
    spec_id: string;
    revision: number;
    manifest_hash: string | null;
    source_profile_id: string;
    destination_profile_id: string;
    slug: string;
    name: string;
    conflict: boolean;
    would_create: boolean;
    dry_run: true;
} | {
    created: {
        id: string;
        slug: string;
        verified: Row;
    };
    recovered?: true | undefined;
    creation_operation_id: string;
    counts: {
        segments: number;
        requirements: number;
        slots: number;
    };
    excluded: string[];
    verify_destination_id?: string | undefined;
    review: import("./ambientCopyReview.js").AmbientReview;
    rebinding_required: {
        paths: string[];
        kind: string;
        draft_ref: string;
    }[];
    excluded_evidence: string[];
    spec_id: string;
    revision: number;
    manifest_hash: string | null;
    source_profile_id: string;
    destination_profile_id: string;
    slug: string;
    name: string;
    conflict: boolean;
    would_create: boolean;
    dry_run: boolean;
}>;
export {};
