export type AmbientReview = Record<string, string>;
export type AmbientReviewOptions = {
    sourceTenantId?: string;
    destinationTenantId?: string;
    expectedReview?: AmbientReview;
};
export declare function ambientReview(fields: Record<string, unknown>): AmbientReview;
export declare function requireAmbientReview(actual: AmbientReview, expected?: AmbientReview, kind?: string): void;
