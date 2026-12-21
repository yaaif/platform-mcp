import type { Runtime } from "../runtime.js";
import { type AmbientReviewOptions } from "./ambientCopyReview.js";
export type McpServerCopyOptions = AmbientReviewOptions & {
    verifyDestinationId?: string;
    source: Runtime;
    destination: Runtime;
    serverId: string;
    newName?: string;
    newEndpoint?: string;
    dryRun: boolean;
    confirm?: boolean;
    onCreated?: (destinationId?: string) => void;
};
export declare class McpServerCopyUnverified extends Error {
    readonly destinationId: string | undefined;
    readonly differingFields: string[];
    constructor(destinationId: string | undefined, message: string, differingFields?: string[]);
}
export declare function copyMcpServer(options: McpServerCopyOptions): Promise<{
    review: import("./ambientCopyReview.js").AmbientReview;
    server_id: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    header_mappings: {
        value_prefix?: string | undefined;
        header_name: string;
        credential_key: string;
    }[];
    headers_to_rebind: {
        value_prefix?: string | undefined;
        header_name: string;
        credential_key: string;
    }[];
    credential_profiles_required: string[];
    credential_ids_copied: boolean;
    credential_mappings_copied: boolean;
    refresh_tools: boolean;
    timeout_seconds?: number | undefined;
    name: string;
    endpoint: string;
    transport_type: string;
    description: string;
    dry_run: boolean;
} | {
    verified_existing: boolean;
    created: {
        id: string;
        verified: {
            timeout_seconds?: number | undefined;
            description?: string | undefined;
            id: string | undefined;
            name: string | undefined;
            endpoint: string | undefined;
            transport_type: string | undefined;
        };
        refresh_required: boolean;
    };
    review: import("./ambientCopyReview.js").AmbientReview;
    server_id: string;
    source_profile_id: string;
    destination_profile_id: string;
    conflict: boolean;
    header_mappings: {
        value_prefix?: string | undefined;
        header_name: string;
        credential_key: string;
    }[];
    headers_to_rebind: {
        value_prefix?: string | undefined;
        header_name: string;
        credential_key: string;
    }[];
    credential_profiles_required: string[];
    credential_ids_copied: boolean;
    credential_mappings_copied: boolean;
    refresh_tools: boolean;
    timeout_seconds?: number | undefined;
    name: string;
    endpoint: string;
    transport_type: string;
    description: string;
    dry_run: boolean;
}>;
