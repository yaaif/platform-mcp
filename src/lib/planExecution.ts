import { safePlanCall } from "./planInputs.js";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import lockfile from "proper-lockfile";

export type PlanRecoveryCall = {name: string; arguments: Record<string, unknown>};

export type PlanExecStep = {
  id: string;
  revision?: number;
  tool: string;
  kind?: "tool" | "manual";
  arguments?: Record<string, unknown>;
  required_inputs?: string[];
  note?: string;
  claim_hash?: string;
  reconciliation_note?: string;
  recovery_calls?: PlanRecoveryCall[];
  dispatch_call?: PlanRecoveryCall & {required_inputs?: string[]};
  recovery_ids?: Record<string, string>;
  status: "claimed" | "reconciliation_required" | "pending" | "done" | "failed" | "skipped";
  result_ids?: Record<string, string>;
  error?: string;
  updated_at?: string;
};

export type PlanExecution = {
  definition_revision?: number;
  revision?: number;
  slug: string;
  plan_path?: string;
  tenant_id?: string;
  profile_id?: string;
  platform_origin?: string;
  spec_id?: string;
  // Last Scenario draft version observed by the plan runner. A resumed plan
  // must refresh readiness and reconcile this before issuing a mutation.
  spec_version?: number;
  created_at: string;
  updated_at: string;
  steps: PlanExecStep[];
};

export type PlanScope = { profile_id: string; tenant_id: string; platform_origin?: string };

async function readPlan(path: string): Promise<PlanExecution | null> {
  try {
    const plan = JSON.parse(await readFile(path, "utf8")) as PlanExecution;
    return { ...plan, revision: plan.revision ?? 0 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function planNames(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter(name => name.endsWith(".json"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

function safeCheckpoint(plan: PlanExecution) {
  const steps = plan.steps.map(safePlanCall);
  return steps.some((step, i) => step !== plan.steps[i]) ? {...plan, steps} : plan;
}

function stepDefinition(step: PlanExecStep) {
  return { id: step.id, tool: step.tool, kind: step.kind, arguments: step.arguments ?? {}, note: step.note, required_inputs: step.required_inputs };
}

export class PlanExecutionStore {
  readonly dir: string;

  constructor(stateHome: string) {
    this.dir = join(stateHome, "plan-executions");
  }

  private scopeDir(scope: PlanScope) {
    const identity = [scope.profile_id, scope.tenant_id];
    if (scope.platform_origin) identity.push(scope.platform_origin);
    const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    return join(this.dir, "scopes", key);
  }

  private filename(slug: string) {
    return createHash("sha256").update(JSON.stringify(slug)).digest("hex") + ".json";
  }

  private legacyPaths(slug: string, scope: PlanScope) {
    const name = slug.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-") + ".json";
    return name.length <= 255 ? [join(this.scopeDir(scope), name), join(this.dir, name)] : [];
  }

  async save(plan: PlanExecution, scope: PlanScope, expectedRevision?: number): Promise<PlanExecution> {
    plan = safeCheckpoint(plan);
    return this.modify(plan.slug, scope, existing => {
      if (expectedRevision !== undefined && existing?.revision !== expectedRevision) {
        throw new Error("Checkpoint revision changed. Read the current execution before replacing it.");
      }
      const ids = plan.steps.map(step => step.id);
      if (ids.some(id => !id.trim()) || new Set(ids).size !== ids.length) {
        throw new Error("Plan step IDs must be nonempty and unique.");
      }
      if (!existing) return plan;
      if (expectedRevision === undefined) {
        const samePlan = (!plan.plan_path || plan.plan_path === existing.plan_path)
          && (!plan.spec_id || plan.spec_id === existing.spec_id)
          && (plan.spec_version === undefined || plan.spec_version <= (existing.spec_version ?? 0))
          && isDeepStrictEqual(plan.steps.map(stepDefinition), existing.steps.map(stepDefinition));
        if (samePlan) return existing;
        throw new Error("To replace this plan, read the current execution and supply expected_revision.");
      }
      if (existing.steps.some(step => step.status === "claimed" || step.status === "reconciliation_required")) {
        throw new Error("Reconcile outstanding operations before replacing the checkpoint.");
      }
      return {
        ...plan, definition_revision: (existing.revision ?? 0) + 1, created_at: existing.created_at, plan_path: plan.plan_path ?? existing.plan_path,
        spec_id: plan.spec_id ?? existing.spec_id,
        spec_version: plan.spec_version ?? (plan.spec_id && plan.spec_id !== existing.spec_id ? undefined : existing.spec_version),
      };
    });
  }

  /** Apply a change to the latest checkpoint, including writes by other bridge processes. */
  async modify(slug: string, scope: PlanScope, change: (current: PlanExecution | null) => PlanExecution): Promise<PlanExecution> {
    const dir = join(this.scopeDir(scope), "by-slug");
    const path = join(dir, this.filename(slug));
    await mkdir(dir, { recursive: true, mode: 0o700 });
    return this.withCheckpointLock(slug, scope, async checkLock => {
      const tmp = `${path}.${randomUUID()}.tmp`;
      try {
        const raw = await this.readScoped(slug, scope);
        if (!raw && scope.platform_origin && await this.readScoped(slug, {profile_id: scope.profile_id, tenant_id: scope.tenant_id})) {
          throw new Error("This legacy checkpoint requires origin review. Use execution_get before adopting it, or choose a new slug.");
        }
        const scrubbed = raw && safeCheckpoint(raw);
        const current = scrubbed && scope.platform_origin && !scrubbed.platform_origin
          ? {...scrubbed, platform_origin: scope.platform_origin} : scrubbed;
        const changed = change(current);
        if (changed === current && current === raw) return current;
        const next = changed === current ? current : { ...safeCheckpoint(changed), ...scope, revision: (current?.revision ?? 0) + 1, updated_at: new Date().toISOString() };
        await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600, flag: "wx" });
        checkLock();
        await rename(tmp, path);
        return next;
      } finally {
        await rm(tmp, { force: true });
      }
    });
  }

  // Share the original per-slug lock with legacy writers and across competing origin adoptions.
  private async withCheckpointLock<T>(slug: string, scope: PlanScope, action: (checkLock: () => void) => Promise<T>): Promise<T> {
    const legacy = {profile_id: scope.profile_id, tenant_id: scope.tenant_id};
    const dir = join(this.scopeDir(legacy), "by-slug");
    await mkdir(dir, {recursive: true, mode: 0o700});
    const path = join(dir, this.filename(slug));
    let lockError: Error | undefined;
    const release = await lockfile.lock(path, {
      realpath: false, stale: 30_000,
      retries: { retries: 120, minTimeout: 5, maxTimeout: 100, factor: 1.3, randomize: true },
      onCompromised: error => { lockError = error; },
    });
    try {
      return await action(() => { if (lockError) throw lockError; });
    } finally {
      await release();
    }
  }

  async adoptLegacy(slug: string, scope: PlanScope, expectedRevision: number) {
    if (!scope.platform_origin) throw new Error("Review the platform origin before adopting a legacy plan.");
    const legacy = {profile_id: scope.profile_id, tenant_id: scope.tenant_id};
    await this.withCheckpointLock(slug, scope, async checkLock => {
      if (await this.readScoped(slug, scope)) throw new Error("A checkpoint already exists for this origin.");
      const plan = await this.readScoped(slug, legacy);
      if (!plan || plan.revision !== expectedRevision) throw new Error("Legacy checkpoint changed or was adopted. Review it again.");
      const dir = join(this.scopeDir(scope), "by-slug");
      await mkdir(dir, {recursive: true, mode: 0o700});
      const file = this.filename(slug);
      // A process may have stopped between linking the old filename and unlinking it.
      for (const alias of this.legacyPaths(slug, legacy)) {
        const other = await readPlan(alias);
        if (!other || other.platform_origin || other.slug !== slug || other.profile_id !== scope.profile_id ||
            (other.tenant_id ?? "") !== scope.tenant_id) continue;
        if (!isDeepStrictEqual(safeCheckpoint(other), safeCheckpoint(plan))) {
          throw new Error("Multiple legacy checkpoints have different progress. Reconcile them before adoption.");
        }
        checkLock();
        await rm(alias);
      }
      checkLock();
      // This rename binds the checkpoint to exactly one origin even if the process stops before recording it in JSON.
      await rename(join(this.scopeDir(legacy), "by-slug", file), join(dir, file));
    });
    return this.get(slug, scope);
  }

  async get(slug: string, scope: PlanScope): Promise<PlanExecution | null> {
    const plan = await this.readScoped(slug, scope);
    if (!plan || (scope.platform_origin === plan.platform_origin && safeCheckpoint(plan) === plan)) return plan;
    // Scrub an older checkpoint atomically against the latest version under the writer lock.
    return this.modify(slug, scope, current => {
      if (!current) throw new Error("Checkpoint no longer exists.");
      return current;
    });
  }

  private async readScoped(slug: string, scope: PlanScope): Promise<PlanExecution | null> {
    const scopedDir = this.scopeDir(scope);
    const dir = join(scopedDir, "by-slug");
    const path = join(dir, this.filename(slug));
    const sameScope = (plan: PlanExecution) =>
      plan.profile_id === scope.profile_id && (plan.tenant_id ?? "") === scope.tenant_id;
    const readCurrent = async () => {
      const plan = await readPlan(path);
      if (plan && (plan.slug !== slug || !sameScope(plan) || (plan.platform_origin && plan.platform_origin !== scope.platform_origin))) {
        throw new Error("Stored checkpoint identity differs from the requested plan.");
      }
      return plan;
    };
    const current = await readCurrent();
    if (current || scope.platform_origin) return current;

    for (const legacy of this.legacyPaths(slug, scope)) {
      const plan = await readPlan(legacy);
      if (!plan || plan.platform_origin || plan.slug !== slug || !sameScope(plan)) continue;
      await mkdir(dir, { recursive: true, mode: 0o700 });
      try {
        // Link first so another reader or writer can win without being overwritten.
        await link(legacy, path);
        await rm(legacy, { force: true });
      } catch (error) {
        if (!["EEXIST", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
      break;
    }
    return readCurrent();
  }

  async list(scope: PlanScope): Promise<{ slug: string; updated_at: string; pending: number; claimed: number; failed: number; reconciliation_required: number }[]> {
    const scopedDir = this.scopeDir(scope);
    const slugs = new Set<string>();
    // Walk old locations first so a checkpoint migrating during enumeration is visible.
    const directories = scope.platform_origin ? [join(scopedDir, "by-slug")] : [this.dir, scopedDir, join(scopedDir, "by-slug")];
    for (const dir of directories) {
      for (const name of await planNames(dir)) {
        const plan = await readPlan(join(dir, name));
        if (plan && plan.profile_id === scope.profile_id && (plan.tenant_id ?? "") === scope.tenant_id) slugs.add(plan.slug);
      }
    }
    const out = [];
    for (const slug of slugs) {
      const exec = await this.get(slug, scope);
      if (exec) out.push({
        slug: exec.slug,
        updated_at: exec.updated_at,
        pending: exec.steps.filter(s => s.status === "pending").length,
        claimed: exec.steps.filter(s => s.status === "claimed").length,
        failed: exec.steps.filter(s => s.status === "failed").length,
        reconciliation_required: exec.steps.filter(s => s.status === "reconciliation_required").length,
      });
    }
    return out.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  resumeHint(exec: PlanExecution) {
    const remaining = exec.steps.filter(s => s.status === "pending" || s.status === "failed")
      .map(step => ({ ...step, ...(exec.spec_id ? { expected_spec_version: exec.spec_version } : {}), expected_step_revision: step.revision ?? exec.definition_revision ?? 0 }));
    const in_flight = exec.steps.filter(s => s.status === "claimed").map(s => ({
      step_id: s.id, expected_step_revision: s.revision, claimed_at: s.updated_at,
      ...(s.recovery_calls && {recovery_calls: s.recovery_calls}),
      ...(s.recovery_ids && {recovery_ids: s.recovery_ids}),
    }));
    const reconciliation_required = exec.steps.filter(s => s.status === "reconciliation_required")
      .map(s => ({step_id: s.id, expected_step_revision: s.revision, error: s.error,
        ...(s.recovery_calls && {recovery_calls: s.recovery_calls}),
        ...(s.recovery_ids && {recovery_ids: s.recovery_ids})}));
    const done = exec.steps.filter((s) => s.status === "done" || s.status === "skipped");
    return {
      complete: remaining.length === 0 && in_flight.length === 0 && reconciliation_required.length === 0,
      in_flight,
      reconciliation_required,
      next_step: in_flight.length || reconciliation_required.length ? null : remaining[0] ?? null,
      remaining,
      completed_count: done.length,
      total: exec.steps.length,
      result_ids_by_step: Object.fromEntries(done.map(step => [step.id, step.result_ids ?? {}])),
      collected_ids: Object.assign({}, ...done.map((s) => s.result_ids ?? {})),
    };
  }
}
