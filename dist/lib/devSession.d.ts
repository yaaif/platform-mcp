import { type Ctx } from "../tools/ctx.js";
type Selection = {
    session_id?: string;
    agent_id?: string;
};
export declare function authoringSelection(ctx: Ctx, explicit?: Selection): Promise<{
    request: {
        expectedContext: import("../auth/context.js").RequestContext;
    };
    session_id: string | undefined;
    agent_id: string | undefined;
}>;
export declare function ensureDevSession(ctx: Ctx, opts?: Selection & {
    force_new?: boolean;
}): Promise<{
    request: {
        expectedContext: import("../auth/context.js").RequestContext;
    };
    session_id: string;
    agent_id: string;
    reused: boolean;
}>;
export {};
