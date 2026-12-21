export const TOOL_INSTALL_SKILL_ID = "__tool_install";
export const TOOL_REMOVE_SKILL_ID = "__tool_remove";
export const TOOL_INSTALL_DISPATCH_TYPE = "tool_install";
export const TOOL_REMOVE_DISPATCH_TYPE = "tool_remove";

export function collectWorkerIds(workerId?: string, workerIds?: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of [workerId, ...(workerIds ?? [])]) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export type DesktopRunLike = {
  id?: string;
  worker_id?: string;
  status?: string;
  skill_id?: string;
  created_at?: string;
  finished_at?: string;
  result?: Record<string, unknown> | null;
  error?: string;
  payload?: Record<string, unknown> | null;
};

function payloadString(payload: Record<string, unknown> | null | undefined, key: string): string {
  const value = payload?.[key];
  return typeof value === "string" ? value.trim() : "";
}

export function runDispatchType(run: DesktopRunLike): string {
  return payloadString(run.payload, "dispatch_type").toLowerCase();
}

// Project only package lifecycle fields. Raw dispatches can include signed URLs and worker environment settings.
export function packageRunSummary(run: DesktopRunLike) {
  const dispatch = runDispatchType(run);
  if (dispatch !== TOOL_INSTALL_DISPATCH_TYPE && dispatch !== TOOL_REMOVE_DISPATCH_TYPE) return undefined;
  const pkg = payloadString(run.payload, "package_id");
  const installation = run.status === "completed" ? installationFrom(run, pkg) : undefined;
  return {
    run_id: run.id, operation_id: payloadString(run.payload, "operation_id") || undefined, worker_id: run.worker_id, status: run.status, dispatch_type: dispatch,
    package_id: pkg, tool_key: payloadString(run.payload, "reviewed_tool_key") || payloadString(run.payload, "tool_key"),
    version: payloadString(run.payload, "version"), platform: payloadString(run.payload, "platform"),
    created_at: run.created_at, finished_at: run.finished_at,
    skipped: run.result?.skipped === true || run.result?.status === "skipped",
    ...installation,
    ...(run.error?.includes("Installed central package differs from the reviewed installation") && { error_code: "installation_changed" }),
  };
}

export function isLifecycleRunForPackage(run: DesktopRunLike, packageId: string, toolKey: string): boolean {
  const pkg = payloadString(run.payload, "package_id");
  const key = payloadString(run.payload, "tool_key");
  if (packageId && pkg) return pkg === packageId;
  return Boolean(toolKey) && key.toLowerCase() === toolKey.toLowerCase();
}

export function latestLifecycleRun(
  runs: DesktopRunLike[],
  workerId: string,
  packageId: string,
  toolKey: string,
  completedOnly = false,
): DesktopRunLike | null {
  let latest: DesktopRunLike | null = null;
  let latestMs = Number.NEGATIVE_INFINITY;
  for (const run of runs) {
    if (String(run.worker_id ?? "").trim() !== workerId) continue;
    if (!isLifecycleRunForPackage(run, packageId, toolKey)) continue;
    const type = runDispatchType(run);
    if (type !== TOOL_INSTALL_DISPATCH_TYPE && type !== TOOL_REMOVE_DISPATCH_TYPE) continue;
    if (completedOnly && run.status?.trim().toLowerCase() !== "completed") continue;
    const timestamp = completedOnly ? run.finished_at ?? run.created_at : run.created_at;
    const runMs = Date.parse(timestamp ?? "");
    if (!Number.isFinite(runMs) || runMs < latestMs) continue;
    latest = run;
    latestMs = runMs;
  }
  return latest;
}

export function latestInstalledVersion(
  runs: DesktopRunLike[],
  workerId: string,
  packageId: string,
  toolKey: string,
): string {
  const completed = latestLifecycleRun(runs, workerId, packageId, toolKey, true);
  return installationFrom(completed, packageId).installed_version;
}

function installationFrom(run: DesktopRunLike | null, packageId: string) {
  if (!run || runDispatchType(run) !== TOOL_INSTALL_DISPATCH_TYPE) {
    return { installed: false, installed_version: "", installed_source: "", installed_package_id: "" };
  }
  const result = run.result;
  const skipped = result?.skipped === true || result?.status === "skipped" || result?.reason === "already_installed";
  // A historical if_missing run without a worker outcome may also have skipped.
  const conditional = String(run.payload?.if_missing).trim().toLowerCase() === "true";
  if (skipped || (conditional && !payloadString(result, "version"))) {
    const source = payloadString(result, "installed_source");
    const id = payloadString(result, "installed_package_id");
    return {
      installed: source === "central_install" && id && id === packageId ? true : null,
      installed_version: payloadString(result, "installed_version"), installed_source: source || "unknown", installed_package_id: id,
    };
  }
  return { installed: true, installed_version: payloadString(result, "version") || payloadString(run.payload, "version"),
    installed_source: "central_install", installed_package_id: payloadString(run.payload, "package_id") };
}

export type WorkerPackageAction = "install" | "upgrade" | "retry" | "wait" | "none" | "unknown";

export type WorkerPackageStatus = {
  worker_id: string;
  latest_run_id: string | null;
  latest_status: string;
  dispatch_type: string;
  installed: boolean | null;
  installed_source: string;
  installed_package_id: string;
  installed_version: string;
  package_version: string;
  update_available: boolean | null;
  recommended_action: WorkerPackageAction;
};

export function summarizeWorkerPackage(
  workerId: string,
  runs: DesktopRunLike[],
  packageId: string,
  toolKey: string,
  packageVersion: string,
): WorkerPackageStatus {
  const latest = latestLifecycleRun(runs, workerId, packageId, toolKey);
  const dispatch = latest ? runDispatchType(latest) : "";
  const status = String(latest?.status ?? "").trim().toLowerCase();
  const completed = latestLifecycleRun(runs, workerId, packageId, toolKey, true);
  const installation = installationFrom(completed, packageId);
  const installed = installation.installed;
  const installedVersion = installation.installed_version;
  const inFlight = status === "queued" || status === "running" || status === "leased";
  const failed = status === "failed" || status === "canceled";
  const updateAvailable = installed === null ? null : Boolean(installed && installedVersion && packageVersion && installedVersion !== packageVersion);

  let recommended: WorkerPackageAction = "install";
  if (inFlight) recommended = "wait";
  else if (failed) recommended = "retry";
  else if (installed === null) recommended = "unknown";
  else if (installed && updateAvailable) recommended = "upgrade";
  else if (installed) recommended = "none";

  return {
    worker_id: workerId,
    latest_run_id: latest?.id ? String(latest.id) : null,
    latest_status: status || "none",
    dispatch_type: dispatch,
    ...installation,
    package_version: packageVersion,
    update_available: updateAvailable,
    recommended_action: recommended,
  };
}
