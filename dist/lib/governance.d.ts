import { z } from "zod";
import type { Ctx } from "../tools/ctx.js";
declare const channel: z.ZodEnum<{
    email: "email";
    chat: "chat";
    ambient: "ambient";
    desktop: "desktop";
}>;
export declare const governanceOperation: z.ZodDiscriminatedUnion<[z.ZodObject<{
    action: z.ZodLiteral<"policy_create">;
    name: z.ZodString;
    policy: z.ZodRecord<z.ZodString, z.ZodUnknown>;
    description: z.ZodOptional<z.ZodString>;
    enabled: z.ZodOptional<z.ZodBoolean>;
    shadow_mode: z.ZodOptional<z.ZodBoolean>;
    is_default: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"policy_update">;
    id: z.ZodString;
    changes: z.ZodObject<{
        name: z.ZodOptional<z.ZodString>;
        description: z.ZodOptional<z.ZodString>;
        enabled: z.ZodOptional<z.ZodBoolean>;
        shadow_mode: z.ZodOptional<z.ZodBoolean>;
        is_default: z.ZodOptional<z.ZodBoolean>;
        policy: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"preset_apply">;
    id: z.ZodString;
    preset_id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"policy_delete">;
    id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"policy_default">;
    id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"revision_create">;
    id: z.ZodString;
    policy: z.ZodRecord<z.ZodString, z.ZodUnknown>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"revision_restore">;
    id: z.ZodString;
    revision_id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"exception_create">;
    kind: z.ZodEnum<{
        guard_bypass: "guard_bypass";
        classification_reaction: "classification_reaction";
    }>;
    data_class: z.ZodOptional<z.ZodString>;
    scope: z.ZodEnum<{
        user: "user";
        tool: "tool";
        skill: "skill";
    }>;
    target: z.ZodString;
    reason: z.ZodString;
    reaction: z.ZodOptional<z.ZodString>;
    agent_id: z.ZodOptional<z.ZodString>;
    stages: z.ZodOptional<z.ZodArray<z.ZodString>>;
    bypass_guards: z.ZodOptional<z.ZodArray<z.ZodString>>;
    expires_at: z.ZodOptional<z.ZodString>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"exception_update">;
    id: z.ZodString;
    changes: z.ZodObject<{
        reaction: z.ZodOptional<z.ZodString>;
        agent_id: z.ZodOptional<z.ZodString>;
        stages: z.ZodOptional<z.ZodArray<z.ZodString>>;
        bypass_guards: z.ZodOptional<z.ZodArray<z.ZodString>>;
        reason: z.ZodOptional<z.ZodString>;
        expires_at: z.ZodOptional<z.ZodString>;
    }, z.core.$strict>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"exception_enable">;
    id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"exception_disable">;
    id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"exception_delete">;
    id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"override_decide">;
    id: z.ZodString;
    decision: z.ZodEnum<{
        allow: "allow";
        deny: "deny";
    }>;
    ttl_hours: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"override_delete">;
    id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"override_reconcile">;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"rollout_create">;
    policy_id: z.ZodString;
    revision_id: z.ZodString;
    name: z.ZodString;
    traffic_percent: z.ZodNumber;
    target_agents: z.ZodOptional<z.ZodArray<z.ZodString>>;
    target_channels: z.ZodOptional<z.ZodArray<z.ZodEnum<{
        email: "email";
        chat: "chat";
        ambient: "ambient";
        desktop: "desktop";
    }>>>;
    started_at: z.ZodOptional<z.ZodString>;
    ended_at: z.ZodOptional<z.ZodString>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"rollout_promote">;
    id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"rollout_abort">;
    id: z.ZodString;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"decision_engine_update">;
    llm_model_config_id: z.ZodString;
    timeout_seconds: z.ZodNumber;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"harness_update">;
    defaults: z.ZodRecord<z.ZodEnum<{
        email: "email";
        chat: "chat";
        ambient: "ambient";
        desktop: "desktop";
    }> & z.core.$partial, z.ZodRecord<z.ZodString, z.ZodUnknown>>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"budget_update">;
    monthly_limit_usd: z.ZodNumber;
    soft_limit_percent: z.ZodOptional<z.ZodNumber>;
    over_limit_action: z.ZodOptional<z.ZodEnum<{
        warn: "warn";
        route_cheap: "route_cheap";
        block: "block";
    }>>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"agent_policy_update">;
    id: z.ZodString;
    guardrail_policy_id: z.ZodOptional<z.ZodString>;
    clear_guardrail_policy_mapping: z.ZodOptional<z.ZodBoolean>;
    harness_defaults: z.ZodOptional<z.ZodRecord<z.ZodEnum<{
        email: "email";
        chat: "chat";
        ambient: "ambient";
        desktop: "desktop";
    }> & z.core.$partial, z.ZodRecord<z.ZodString, z.ZodUnknown>>>;
    clear_harness_defaults: z.ZodOptional<z.ZodBoolean>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"runtime_defaults_adopt">;
    scope: z.ZodEnum<{
        agent: "agent";
        tenant: "tenant";
    }>;
    agent_id: z.ZodOptional<z.ZodString>;
    channels: z.ZodOptional<z.ZodArray<z.ZodEnum<{
        email: "email";
        chat: "chat";
        ambient: "ambient";
        desktop: "desktop";
    }>>>;
}, z.core.$strict>, z.ZodObject<{
    action: z.ZodLiteral<"eval_review">;
    id: z.ZodString;
    status: z.ZodEnum<{
        candidate: "candidate";
        accepted: "accepted";
        rejected: "rejected";
    }>;
}, z.core.$strict>], "action">;
export type GovernanceOperation = z.infer<typeof governanceOperation>;
export declare const resourceSchema: z.ZodEnum<{
    agent: "agent";
    dry_run: "dry_run";
    policy: "policy";
    policies: "policies";
    revisions: "revisions";
    presets: "presets";
    exceptions: "exceptions";
    exception: "exception";
    exception_history: "exception_history";
    overrides: "overrides";
    rollouts: "rollouts";
    decision_engine: "decision_engine";
    decision_engine_status: "decision_engine_status";
    runtime_status: "runtime_status";
    harness: "harness";
    harness_telemetry: "harness_telemetry";
    budget: "budget";
    cost_report: "cost_report";
    retention: "retention";
    runtime_overrides: "runtime_overrides";
    eval_candidates: "eval_candidates";
    agents: "agents";
    replay: "replay";
    replay_start: "replay_start";
}>;
export type Resource = z.infer<typeof resourceSchema>;
export declare const evaluationSchema: z.ZodObject<{
    policy: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    user_input: z.ZodOptional<z.ZodString>;
    model_output: z.ZodOptional<z.ZodString>;
    session_channel: z.ZodOptional<z.ZodEnum<{
        email: "email";
        chat: "chat";
        ambient: "ambient";
        desktop: "desktop";
    }>>;
    tool_call: z.ZodOptional<z.ZodObject<{
        name: z.ZodString;
        args: z.ZodRecord<z.ZodString, z.ZodUnknown>;
    }, z.core.$strict>>;
    policy_id: z.ZodOptional<z.ZodString>;
    candidate_policy: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
    candidate_revision_id: z.ZodOptional<z.ZodString>;
    days: z.ZodOptional<z.ZodNumber>;
    limit: z.ZodOptional<z.ZodNumber>;
}, z.core.$strict>;
export type Selector = {
    evaluation?: z.infer<typeof evaluationSchema>;
    resource: Resource;
    id?: string;
    revision_id?: string;
    limit?: number;
    offset?: number;
    channel?: z.infer<typeof channel>;
    from?: string;
    to?: string;
    status?: string;
    policy_id?: string;
};
export declare const operationNames: ("policy_create" | "policy_update" | "preset_apply" | "policy_delete" | "policy_default" | "revision_create" | "revision_restore" | "exception_create" | "exception_update" | "exception_enable" | "exception_disable" | "exception_delete" | "override_decide" | "override_delete" | "override_reconcile" | "rollout_create" | "rollout_promote" | "rollout_abort" | "decision_engine_update" | "harness_update" | "budget_update" | "agent_policy_update" | "runtime_defaults_adopt" | "eval_review")[];
export declare function identity(ctx: Ctx): Promise<{
    subject: string;
    tenant: string;
    profile: string;
    origin: string;
    permissions: string[];
}>;
export type Identity = Awaited<ReturnType<typeof identity>>;
export declare function permissionsFor(action: string): string[];
export declare function requirePermissions(who: Identity, needed: string[]): void;
export declare function inspectPath(s: Selector): string;
export declare function inspect(ctx: Ctx, who: Identity, selector: Selector): Promise<unknown>;
export declare function bounded(value: unknown, maxChars?: number): unknown;
export declare function route(operation: GovernanceOperation): {
    method: string;
    path: string;
    body?: Record<string, unknown>;
    read: Selector;
};
export declare function changeDiff(before: unknown, operation: GovernanceOperation, body?: Record<string, unknown>): unknown;
export type Step = {
    operation: GovernanceOperation;
    before: unknown;
    requested: unknown;
    validation: unknown[];
    rollback: string;
    diff: unknown;
    status: "pending" | "applying" | "applied" | "failed" | "uncertain";
    result?: unknown;
    verification?: unknown;
    error?: string;
};
export type Proposal = {
    id: string;
    owner: Omit<Identity, "permissions">;
    created_at: string;
    baseline: string;
    review_digest: string;
    status: "preview" | "applying" | "applied" | "partial" | "failed" | "needs_review";
    steps: Step[];
};
export declare function getProposal(ctx: Ctx, who: Identity, proposalId: string): Promise<Proposal>;
export declare function preview(ctx: Ctx, who: Identity, operations: GovernanceOperation[]): Promise<Proposal>;
export declare function apply(ctx: Ctx, proposalId: string, reviewDigest: string, confirm: boolean): Promise<Proposal>;
export {};
