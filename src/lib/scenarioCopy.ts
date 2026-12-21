import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { ApiContextChangedError, ApiHttpError } from "../client/http.js";
import { ambientReview, requireAmbientReview, type AmbientReviewOptions } from "./ambientCopyReview.js";
import { portableScenarioSegments } from "./scenarioDraft.js";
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

type Document = {
  manifest_hash?: string;
  snapshot?: {
    id?: string;
    slug?: string;
    name?: string;
    description?: string;
    status?: string;
    source?: string;
    segments?: Array<Record<string, unknown>>;
    requirements?: Array<Record<string, unknown>>;
    slots?: Array<Record<string, unknown>>;
  };
};

function pick(record: Record<string, unknown>, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter((key) => record[key] !== undefined).map((key) => [key, record[key]]));
}

export class ScenarioCopyUnverified extends Error {
  constructor(readonly destinationId: string | undefined, message: string, readonly differingFields: string[] = []) {
    super(message);
  }
}

type Row = Record<string, unknown>;

// The API assigns row IDs, sorts by sort_order and seeds empty draft segments for newer sections.
function matchesDraftRows(expected: Row[], readback: unknown, key: string): boolean {
  const rows = readback ?? [];
  if (!Array.isArray(rows)) return false;
  const remaining = new Map(expected.map(row => [row[key], row]));
  if (remaining.size !== expected.length) return false;
  const seen = new Set<string>();
  for (const row of rows) {
    const id = row?.[key];
    if (typeof id !== "string" || seen.has(id)) return false;
    seen.add(id);
    const reviewed = remaining.get(id);
    if (!reviewed) {
      if (key !== "segment_key" || row.status !== "draft" || row.body_md !== "" || !isDeepStrictEqual(row.payload, {})) return false;
      continue;
    }
    if (key === "slot_key" && row.binding != null) return false;
    for (const [field, value] of Object.entries(reviewed)) {
      // Unspecified segment titles and sort orders use the server's template defaults.
      if (value === undefined) continue;
      if (row[field] == null && Array.isArray(value) && value.length === 0) continue;
      if (!isDeepStrictEqual(row[field], value)) return false;
    }
    remaining.delete(id);
  }
  return remaining.size === 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

// Project the draft's portable fields, ignoring destination IDs and empty
// template sections. Order rows by their stable keys, not readback order.
export function draftProjection(draft: Row) {
  function rows(name: string, key: string, project: (row: Row) => Row) {
    const list = draft[name];
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw new Error("Invalid Scenario " + name);
    const seen = new Set<string>();
    return list.map(row => {
      if (!row || typeof row[key] !== "string" || seen.has(row[key])) throw new Error("Invalid Scenario " + name);
      seen.add(row[key]);
      return project(row);
    }).sort((a, b) => String(a[key]).localeCompare(String(b[key]), "en"));
  }
  return ambientReview({draft_projection: {
    ...pick(draft, ["slug", "status"]),
    name: text(draft.name), description: text(draft.description),
    segments: rows("segments", "segment_key", row => ({
      ...pick(row, ["segment_key", "status", "sort_order"]),
      ...(row.title !== undefined && {title: text(row.title)}),
      body_md: row.body_md ?? "", payload: row.payload ?? {},
    })).filter(row => row.status !== "draft" || row.body_md !== "" || !isDeepStrictEqual(row.payload, {})),
    requirements: rows("requirements", "req_key", row => ({
      ...pick(row, ["req_key", "priority", "category", "status", "sort_order"]),
      title: text(row.title), statement: text(row.statement), acceptance_criteria: row.acceptance_criteria ?? [],
    })),
    slots: rows("slots", "slot_key", row => ({
      ...pick(row, ["slot_key", "kind", "status", "sort_order"]),
      expected_name: text(row.expected_name), notes: text(row.notes), requirement_keys: row.requirement_keys ?? [],
      bound: row.binding != null,
    })),
  }}).draft_projection;
}

export function validateScenarioCopy(dryRun: boolean, revision?: number, confirm?: boolean) {
  if (revision !== undefined && (!Number.isSafeInteger(revision) || revision < 1)) return "Invalid source Scenario revision.";
  if (!dryRun && revision === undefined) return "Pass the revision from the Scenario copy preview (--revision).";
  if (!dryRun && !confirm) return "review the copy preview first, then rerun with --yes";
}

export class ScenarioCreationUnconfirmed extends Error {
  constructor(readonly operationId: string, message: string, readonly slug?: string, readonly receiptState?: "not_recorded") { super(message); }
}

type ScenarioDestination = Pick<Runtime, "api" | "cfg">;

function reviewDestination(destination: ScenarioDestination, tenantId: string | undefined, slug: string) {
  return [destination.cfg.activeProfileId, destination.cfg.apiBaseUrl, destination.cfg.agentBaseUrl, tenantId, slug];
}

async function scenarioCreationReceipt(destination: ScenarioDestination, operationId: string, review: NonNullable<AmbientReviewOptions["expectedReview"]>, slug: string) {
  let receipt: {operation_id: string; spec_id: string; review_digest: string};
  try {
    receipt = await destination.api.agentJSON("GET", `/api/agent-specs/creation-operations/${encodeURIComponent(operationId)}`);
  } catch (error) {
    const unrecorded = error instanceof ApiHttpError && error.status === 404 && /Scenario creation operation/i.test(error.message);
    throw new ScenarioCreationUnconfirmed(operationId, unrecorded
      ? "No Scenario creation receipt was found. The original outcome is unconfirmed."
      : "Unable to read the Scenario creation receipt.", slug, unrecorded ? "not_recorded" : undefined);
  }
  if (receipt?.operation_id !== operationId || receipt.review_digest !== ambientReview({review}).review || !receipt.spec_id?.trim()) {
    throw new ScenarioCreationUnconfirmed(operationId, "The Scenario creation receipt does not match the reviewed draft and destination.", slug);
  }
  return receipt.spec_id;
}

export async function recoverScenarioCreation(destination: ScenarioDestination, tenantId: string | undefined, slug: string, operationId: string,
  review: NonNullable<AmbientReviewOptions["expectedReview"]>) {
  if (ambientReview({destination: reviewDestination(destination, tenantId, slug)}).destination !== review.destination) {
    throw new Error("The Scenario recovery destination differs from the original review.");
  }
  const destination_id = await scenarioCreationReceipt(destination, operationId, review, slug);
  let draft_state: "present" | "matching" | "changed" | "missing" | "unknown" = "unknown";
  try {
    const draft = await destination.api.agentJSON<Row>("GET", `/api/agent-specs/${encodeURIComponent(destination_id)}`);
    if (draft?.id === destination_id) {
      draft_state = review.draft_projection
        ? draftProjection(draft) === review.draft_projection && (typeof draft.version !== "number" || draft.version === 1) ? "matching" : "changed"
        : "present";
    }
  } catch (error) {
    if (error instanceof ApiHttpError && error.status === 404) draft_state = "missing";
  }
  return {creation_operation_id: operationId, destination_id, destination_slug: slug, creation_state: "recorded",
    draft_state, draft_verified: draft_state === "matching"};
}

export async function copyScenario(options: ScenarioCopyOptions) {
  const { source, destination, specId, newSlug, dryRun, confirm } = options;
  let revision = options.revision;
  const error = validateScenarioCopy(dryRun, revision, confirm);
  if (error) throw new Error(error);
  if (revision === undefined) {
    const current = await source.api.agentJSON<{ current_revision?: number; version?: number }>(
      "GET",
      `/api/agent-specs/${encodeURIComponent(specId)}`,
    );
    revision = current.current_revision ?? current.version;
  }
  if (revision === undefined || !Number.isSafeInteger(revision) || revision < 1) throw new Error("Invalid source Scenario revision.");
  const document = await source.api.agentJSON<Document>(
    "GET",
    `/api/agent-specs/${encodeURIComponent(specId)}/revisions/${revision}/export`,
  );
  const snapshot = document.snapshot;
  if (!snapshot?.slug) throw new Error("source Scenario export has no snapshot slug");
  const slug = (newSlug?.trim() || snapshot.slug).toLowerCase().replaceAll(" ", "-");
  if (options.expectedSlug && options.expectedSlug !== slug) throw new Error("The destination slug differs from the reviewed Scenario.");
  const listed = options.verifyDestinationId || options.recoverCreationId || options.previewRecovery ? {items: []} : await destination.api.agentJSON<{ items?: { slug?: string }[] }>(
    "GET",
    `/api/agent-specs?q=${encodeURIComponent(slug)}&limit=200`,
  );
  let conflict = (listed.items ?? []).some((item) => item.slug === slug);
  const draft = portableScenarioSegments(snapshot.segments ?? []);
  const body = {
    slug,
    name: snapshot.name ?? slug,
    description: snapshot.description ?? "",
    status: "draft",
    source: "server_copy",
    segments: draft.segments.map(segment => ({...segment, body_md: segment.body_md ?? "", payload: segment.payload ?? {}})),
    requirements: (snapshot.requirements ?? []).map((item) => ({
      ...pick(item, ["req_key", "title"]), statement: item.statement ?? "", priority: item.priority || "must",
      category: item.category || "functional", acceptance_criteria: item.acceptance_criteria ?? [], sort_order: item.sort_order ?? 0, status: "open",
    })),
    slots: (snapshot.slots ?? []).map((item, index) => ({
      ...pick(item, ["slot_key", "kind"]), expected_name: item.expected_name ?? "", notes: item.notes ?? "",
      requirement_keys: item.requirement_keys ?? [], sort_order: item.sort_order || index + 1, status: "planned",
    })),
  };
  const review = ambientReview({
    source: [source.cfg.activeProfileId, source.cfg.apiBaseUrl, source.cfg.agentBaseUrl, options.sourceTenantId, specId, snapshot.id, revision],
    destination: reviewDestination(destination, options.destinationTenantId, slug),
    draft: body,
  });
  // Keep existing three-digest receipts usable for full verification.
  if (!options.expectedReview || options.expectedReview.draft_projection) review.draft_projection = draftProjection(body);
  const operationId = options.recoverCreationId ?? options.creationOperationId ?? randomUUID();
  const reviewDigest = ambientReview({review}).review;
  let createdId = options.verifyDestinationId;
  if (!dryRun || options.recoverCreationId || (conflict && options.creationOperationId && options.expectedReview)) {
    requireAmbientReview(review, options.expectedReview, "Scenario");
  }
  if (options.recoverCreationId) createdId = await scenarioCreationReceipt(destination, operationId, review, slug);
  if (conflict && options.creationOperationId && options.expectedReview) {
    createdId = await scenarioCreationReceipt(destination, operationId, review, slug);
    conflict = false;
  }
  const preview = {
    review,
    rebinding_required: draft.rebinding_required,
    excluded_evidence: draft.excluded_evidence,
    spec_id: specId,
    revision,
    manifest_hash: document.manifest_hash ?? null,
    source_profile_id: source.cfg.activeProfileId,
    destination_profile_id: destination.cfg.activeProfileId,
    slug,
    name: snapshot.name ?? slug,
    conflict,
    would_create: !conflict && !createdId && !options.previewRecovery,
    ...(createdId && {verify_destination_id: createdId}),
    creation_operation_id: operationId,
    counts: {
      segments: snapshot.segments?.length ?? 0,
      requirements: snapshot.requirements?.length ?? 0,
      slots: snapshot.slots?.length ?? 0,
    },
    excluded: ["bindings", "release_history", "provenance", "tenant_ids", "credentials", "tokens"],
  };
  if (dryRun && !options.recoverCreationId) return { dry_run: true as const, ...preview };
  if (conflict) throw new Error(`destination Scenario slug already exists: ${slug}; choose --new-slug`);
  const recovered = Boolean(createdId && !options.verifyDestinationId);
  if (!createdId) {
    try {
      const created = await destination.api.agentJSON<{ id?: string }>("POST", "/api/agent-specs", {
        ...body, creation_operation_id: operationId, creation_review_digest: reviewDigest,
      }, { retryStaleSocket: false });
      createdId = typeof created?.id === "string" ? created.id.trim() : undefined;
      if (!createdId) throw new Error("Scenario creation returned no destination ID.");
    } catch (error) {
      if (error instanceof ApiContextChangedError || (error instanceof ApiHttpError && error.status < 500 && ![408, 409].includes(error.status))) throw error;
      throw new ScenarioCreationUnconfirmed(operationId, "Scenario creation is unconfirmed. Check the original creation operation before retrying.", slug);
    }
  }
  if (!options.verifyDestinationId) options.onCreated?.(createdId);
  let verified: Row;
  try {
    verified = await destination.api.agentJSON("GET", `/api/agent-specs/${encodeURIComponent(createdId)}`);
  } catch (error) {
    throw new ScenarioCopyUnverified(createdId, `Could not verify Scenario ${createdId}: ${String(error)}`);
  }
  const fields = Object.entries({id: createdId, slug, status: "draft", name: body.name, description: body.description})
    .filter(([field, value]) => verified?.[field] !== value).map(([field]) => field);
  for (const [collection, key] of [["segments", "segment_key"], ["requirements", "req_key"], ["slots", "slot_key"]] as const) {
    if (!matchesDraftRows(body[collection], verified?.[collection], key)) fields.push(collection);
  }
  if (fields.length) throw new ScenarioCopyUnverified(createdId, `Scenario ${createdId} differs from the reviewed draft in ${fields.join(", ")}.`, fields);
  return { dry_run: dryRun, ...preview, ...(recovered && {recovered}), created: { id: createdId, slug, verified } };
}
