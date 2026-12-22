import { type ApiRequestOpts } from "../client/http.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type Ctx } from "./ctx.js";
declare const promotionBinding: z.ZodObject<{
    run_id: z.ZodGUID;
    operation_id: z.ZodGUID;
    deployment_id: z.ZodGUID;
    commit: z.ZodString;
    deployment_name: z.ZodOptional<z.ZodString>;
}, z.core.$strip>;
export type SourceBuild = {
    id: string;
    runtime: string;
    state: string;
    commit: string;
    source_id?: string;
    change_id?: string;
    build_log?: string;
    has_build_log?: boolean;
    deployment_id?: string;
    release_deployment_id?: string;
    promotion?: z.infer<typeof promotionBinding> | null;
    remote_url: string;
    platform: string;
    artifact_sha256: string;
    artifact_name: string;
    archive_format: string;
    entrypoint: string;
    /** Whether a server build ran the project's tests: passed, none, or absent when unknown. */
    tests?: string;
    /** Processor type of a compiled program. Absent for a source package. */
    arch?: string;
    /** Set for builds from the tenant's own machines: signed, notarized or unsigned. */
    signing?: string;
};
/** The platform sets the real limit (200 MB by default). This only bounds memory. */
export declare const maxArchive: number;
/** Downloads a build's archive and checks it against the recorded digest. */
export declare function buildArchive(api: Ctx["api"], run: SourceBuild, opts: ApiRequestOpts): Promise<Buffer>;
export declare function registerMcpSourceTools(server: McpServer, ctx: Ctx): void;
export {};
