import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { reviewedScope, type Ctx } from "./ctx.js";
declare const deploymentAttempt: z.ZodObject<{
    action: z.ZodEnum<{
        register: "register";
        deploy: "deploy";
        redeploy: "redeploy";
    }>;
    operation_id: z.ZodUUID;
}, z.core.$strict>;
export declare function deploymentAttemptCheck(ctx: Ctx, deployment_id: string, expected_scope: ReturnType<typeof reviewedScope>, attempt: z.infer<typeof deploymentAttempt>): {
    name: string;
    arguments: Record<string, unknown>;
};
/**
 * MCPServer deployment lifecycle and runtime inspection.
 */
export declare function registerMcpDeploymentTools(server: McpServer, ctx: Ctx): void;
export {};
