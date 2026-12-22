import { z } from "zod";
import type { ApiClient, ApiRequestOpts } from "../client/http.js";
declare const manifestSchema: z.ZodObject<{
    tool_key: z.ZodString;
    version: z.ZodString;
    display_name: z.ZodOptional<z.ZodString>;
    description: z.ZodOptional<z.ZodString>;
    interpreter: z.ZodOptional<z.ZodString>;
    command_args: z.ZodOptional<z.ZodArray<z.ZodString>>;
    env_template: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
    capabilities: z.ZodOptional<z.ZodArray<z.ZodString>>;
    timeout_seconds: z.ZodOptional<z.ZodNumber>;
}, z.core.$strip>;
export type SourcePackage = ReturnType<typeof launchFrom>;
declare function launchFrom(manifest: z.infer<typeof manifestSchema>, example: string): {
    tool_key: string;
    version: string;
    display_name: string;
    description: string;
    interpreter: string;
    command_args: string[];
    env_template: {
        [x: string]: string;
    };
    capabilities: string[];
    timeout_seconds: number;
};
/** Reads a desktop project's launch settings from the exact commit that was built. */
export declare function readSourcePackage(api: ApiClient, build: {
    source_id?: string;
    change_id?: string;
    commit: string;
}, opts: ApiRequestOpts): Promise<SourcePackage>;
/** Applies chosen values. Settings that are blank in the project and were not decided are returned by name. */
export declare function withSettings(template: Record<string, string>, settings?: Record<string, string>): {
    env_template: {
        [x: string]: string;
    };
    undecided: string[];
};
export {};
