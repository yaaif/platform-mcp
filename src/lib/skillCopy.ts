import { createHash, randomUUID } from "node:crypto";
import { ApiHttpError } from "../client/http.js";
import { ambientReview, requireAmbientReview, type AmbientReviewOptions } from "./ambientCopyReview.js";
import type { Runtime } from "../runtime.js";

export type SkillCopyOptions = AmbientReviewOptions & {
  source: Runtime;
  destination: Runtime;
  skillId: string;
  newSkillId?: string;
  resumeToken?: string;
  recoverCreationId?: string;
  creationOperationId?: string;
  dryRun: boolean;
  confirm?: boolean;
  onCreated?: (destinationId?: string) => void;
};

export class SkillCopyInterrupted extends Error {
  constructor(message: string, readonly receipt: Record<string, unknown>) {
    super(message);
  }
}

type SkillMetadata = {
  created_at?: string;
  content_hash?: string;
  storage_key?: string;
  id?: string;
  name?: string;
  description?: string;
  instruction?: string;
  tools?: Array<string | {name: string}>;
  allowed_tools?: string[];
  classification?: string;
  data_classification?: string;
  personal?: boolean;
  enabled?: boolean;
};

type FileNode = {
  path?: string;
  name?: string;
  kind?: string;
  children?: FileNode[];
};

type FileContent = {
  path: string;
  content: string;
  destinationPath: string;
  sourceSha256: string;
};

function flatten(node: FileNode | undefined, files: FileNode[] = []): FileNode[] {
  if (!node) return files;
  if (!node.children?.length && (node.kind === "file" || node.kind === "regular" || !node.kind)) files.push(node);
  for (const child of node.children ?? []) flatten(child, files);
  return files;
}

function safeRelative(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.split("/").some((part) => part === ".." || part === "." || !part)) {
    throw new Error(`unsafe skill file path: ${path}`);
  }
  return normalized;
}

function destinationPath(sourceId: string, newId: string, path: string): string {
  const relative = safeRelative(path);
  if (relative === "SKILL.md") return `${newId}/SKILL.md`;
  return relative.startsWith(`${sourceId}/`) ? `${newId}/${relative.slice(sourceId.length + 1)}` : `${newId}/${relative}`;
}

function sensitiveReason(path: string, content: string): string | undefined {
  const name = path.split("/").pop()!.toLowerCase();
  if (name === "credentials.yaml" || name === ".env" || name.startsWith(".env.") || /^(id_rsa|id_ed25519|.*\.(?:pem|key|p12|pfx|jks|keystore))$/.test(name)) {
    return "credential or private-key file";
  }
  if (/-----BEGIN [^-]*PRIVATE KEY-----/.test(content)) return "embedded private key";
  return undefined;
}

function frontmatterName(content: string, newId: string): string {
  const name = newId.split("/").pop() ?? newId;
  return content.replace(/^name:\s*.+$/m, `name: ${name}`);
}

export async function copySkill(options: SkillCopyOptions) {
  const { source, destination, skillId, newSkillId, dryRun, confirm, recoverCreationId, creationOperationId } = options;
  if ([recoverCreationId, creationOperationId, options.resumeToken].filter(Boolean).length > 1) {
    throw new Error("Use one creation operation ID or resume token.");
  }
  let resumeToken = options.resumeToken;
  const sourceResult = await source.api.agentJSON<{ items?: SkillMetadata[] }>(
    "GET",
    `/api/skills?ids=${encodeURIComponent(skillId)}&limit=1`,
  );
  const metadata = sourceResult.items?.[0];
  if (metadata?.id !== skillId) throw new Error(`skill not found: ${skillId}`);
  const { data_classification, personal } = metadata;
  if (!data_classification || !["public", "internal", "confidential", "secret"].includes(data_classification) || typeof personal !== "boolean") {
    throw new Error("Cannot verify the source skill's data classification and personal setting.");
  }
  const governance = { data_classification, personal };
  const matchesGovernance = (skill?: SkillMetadata) =>
    skill?.data_classification === data_classification && skill.personal === personal;
  const sourceDir = metadata.storage_key || skillId;
  const tree = await source.api.agentJSON<{ root?: FileNode }>("GET", `/api/skill-files/tree?scope=catalog&path=${encodeURIComponent(sourceDir)}`);
  const files = flatten(tree.root ?? tree as FileNode);
  if (!files.length) throw new Error(`skill has no files: ${skillId}`);
  if (files.length > 500) throw new Error("skill pack exceeds the 500-file copy limit");
  const id = newSkillId?.trim() || skillId;
  const existing = await destination.api.agentJSON<{ items?: SkillMetadata[] }>(
    "GET",
    `/api/skills?ids=${encodeURIComponent(id)}&limit=1`,
  );
  const conflict = Boolean(existing.items?.length);
  const contents: FileContent[] = [];
  const excluded: Array<{ path: string; reason: string }> = [];
  let totalBytes = 0;
  for (const file of files) {
    const path = file.path ?? file.name ?? "";
    const view = await source.api.agentJSON<{ content?: string }>("GET", `/api/skill-files/content?scope=tenant_catalog&path=${encodeURIComponent(path)}`);
    if (typeof view.content !== "string") throw new Error(`Missing source content for ${path}`);
    const content = view.content;
    const reason = sensitiveReason(path, content);
    if (reason) {
      if (path.endsWith("SKILL.md")) throw new Error(`refusing to copy sensitive ${path}: ${reason}`);
      excluded.push({ path, reason });
      continue;
    }
    totalBytes += Buffer.byteLength(content);
    if (totalBytes > 10 * 1024 * 1024) throw new Error("skill pack exceeds the 10 MiB content copy limit");
    const target = destinationPath(sourceDir, id, path);
    contents.push({ path, sourceSha256: createHash("sha256").update(content).digest("hex"), content: path.endsWith("SKILL.md") ? frontmatterName(content, id) : content, destinationPath: target });
  }
  const enabled = metadata.enabled ?? true;
  const tools = (metadata.tools ?? []).map(tool => typeof tool === "string" ? tool : tool.name);
  const legacyBody = {
    id,
    name: id.split("/").pop() ?? id,
    description: metadata.description ?? "",
    instruction: metadata.instruction ?? "",
    tools,
    allowed_tools: metadata.allowed_tools ?? tools,
    classification: metadata.classification ?? "general",
    enabled: false,
    updated_by: destination.cfg.client.updatedBy,
    assigned_user_emails: [],
    scaffold: { include_references: true, include_examples: false },
  };
  const createBody = { ...legacyBody, ...governance };
  const manifest = contents.map(file => ({
    source: file.path, destination: file.destinationPath, source_sha256: file.sourceSha256,
    sha256: createHash("sha256").update(file.content).digest("hex"),
  })).sort((a, b) => a.destination.localeCompare(b.destination));
  const scope = {
    source: {profile_id: source.cfg.activeProfileId, api_url: source.cfg.apiBaseUrl, agent_url: source.cfg.agentBaseUrl,
      tenant_id: options.sourceTenantId, skill_id: skillId},
    destination: {profile_id: destination.cfg.activeProfileId, api_url: destination.cfg.apiBaseUrl, agent_url: destination.cfg.agentBaseUrl,
      tenant_id: options.destinationTenantId, skill_id: id},
  };
  const review = ambientReview({
    scope,
    files: manifest, excluded: excluded.slice().sort((a, b) => a.path.localeCompare(b.path)),
    enabled, ...governance, description: legacyBody.description, instruction: legacyBody.instruction,
    classification: legacyBody.classification, tools, allowed_tools: legacyBody.allowed_tools,
  });
  const creationReviewDigest = ambientReview({creation: review}).creation;
  const preview = {
    review, scope, enabled,
    skill_id: skillId,
    new_skill_id: id,
    source_profile_id: source.cfg.activeProfileId,
    destination_profile_id: destination.cfg.activeProfileId,
    conflict,
    ...governance,
    files: manifest,
    excluded,
    total_bytes: totalBytes,
    mappings_copied: false,
    bindings_copied: false,
  };
  const legacyTokenFor = (createdAt: string, body: typeof legacyBody = createBody) => createHash("sha256").update(JSON.stringify([
    preview.source_profile_id, preview.destination_profile_id, skillId, createdAt, enabled,
    body,
    contents.map(f => [f.destinationPath, f.content]).sort(([a], [b]) => a.localeCompare(b)),
  ])).digest("hex");
  const tokenFor = (createdAt: string, scaffoldDigest?: string) => scaffoldDigest
    ? `v3:${scaffoldDigest}:${ambientReview({receipt: [review, createdAt, scaffoldDigest]}).receipt}`
    : `v2:${ambientReview({receipt: [review, createdAt]}).receipt}`;
  let scaffoldDigest: string | undefined;
  let requiresScopeReview = false;
  let staged = existing.items?.find(row => row.id === id);
  function retiredCreation(operationId: string, error: unknown): never {
    if (error instanceof ApiHttpError && error.status === 410 && error.code === "skill_creation_retired") {
      throw new SkillCopyInterrupted("The skill created by this preview was deleted. Review a fresh preview before creating it again.", {
        outcome: "retired", code: error.code, creation_operation_id: operationId, intended_skill_id: id,
      });
    }
    throw error;
  }
  async function recover(operationId: string) {
    const saved = await destination.api.agentJSON<{
      operation_id: string; skill_id: string; created_at: string; review_digest: string; scaffold_digest: string;
    }>("GET", `/api/skills/creation-receipts/${encodeURIComponent(operationId)}`).catch(error => retiredCreation(operationId, error));
    if (!staged) {
      const current = await destination.api.agentJSON<{items?: SkillMetadata[]}>(
        "GET", `/api/skills?ids=${encodeURIComponent(id)}&limit=1`,
      );
      staged = current.items?.find(row => row.id === id);
    }
    if (saved.operation_id !== operationId || saved.skill_id !== id || saved.review_digest !== creationReviewDigest ||
        !saved.created_at || saved.created_at !== staged?.created_at || !/^[a-f0-9]{64}$/.test(saved.scaffold_digest)) {
      throw new Error("The recorded creation does not match the reviewed skill, installation, and tenant.");
    }
    scaffoldDigest = saved.scaffold_digest;
    resumeToken = tokenFor(saved.created_at, scaffoldDigest);
  }
  if (recoverCreationId) await recover(recoverCreationId);
  else if (creationOperationId && conflict) await recover(creationOperationId);
  if (resumeToken) {
    // Legacy receipts omitted governance and sometimes requested a generated examples.md.
    // Their staged settings and files still have to match before activation.
    const createdAt = staged?.created_at;
    const receiptBodies = [createBody, legacyBody, { ...legacyBody, scaffold: { ...legacyBody.scaffold, include_examples: true } }];
    const token = resumeToken;
    const scaffoldToken = /^v3:([a-f0-9]{64}):[a-f0-9]{64}$/.exec(token);
    scaffoldDigest = scaffoldToken?.[1];
    requiresScopeReview = !token.startsWith("v2:") && !scaffoldToken;
    const matches = createdAt && (requiresScopeReview
      ? receiptBodies.some(body => token === legacyTokenFor(createdAt, body))
      : token === tokenFor(createdAt, scaffoldDigest));
    if (!matches) {
      throw new Error("The staged skill, source files or platform scope changed. Review the destination before resuming.");
    }
    if (!matchesGovernance(staged) && dryRun) throw new Error("Review the staged skill's governance before resuming.");
  }
  preview.conflict = conflict && !resumeToken;
  const operationId = creationOperationId ?? recoverCreationId ?? (resumeToken ? undefined : randomUUID());
  if (dryRun) return { dry_run: true, ...preview, ...(operationId && {creation_operation_id: operationId}),
    ...(requiresScopeReview && {requires_scope_review: true}),
    ...((recoverCreationId || creationOperationId) && resumeToken && {resume_token: resumeToken}) };
  if (!confirm) throw new Error("review the skill copy preview first, then rerun with --yes");
  if (preview.conflict) throw new Error(`destination skill already exists: ${id}; choose --new-id`);
  if (options.expectedReview || creationOperationId || !resumeToken || requiresScopeReview) requireAmbientReview(review, options.expectedReview, "Skill");
  if (!resumeToken && operationId) {
    try {
      staged = await destination.api.agentJSON<SkillMetadata>("POST", "/api/skills",
        {...createBody, creation_operation_id: operationId, creation_review_digest: creationReviewDigest}, {retryStaleSocket: false});
      if (staged?.id !== id || !staged.created_at) throw new Error("Staged skill response has no verified creation identity.");
    } catch (error) {
      if (creationOperationId && error instanceof ApiHttpError && [400, 409].includes(error.status)) {
        try { await recover(operationId); }
        catch (lookupError) {
          if (lookupError instanceof ApiHttpError && lookupError.status === 404) throw error;
          throw lookupError;
        }
      } else {
        if (error instanceof ApiHttpError && error.status < 500 && error.status !== 408) retiredCreation(operationId, error);
        throw new SkillCopyInterrupted("Skill creation could not be confirmed. Recover the original operation before retrying.", {
          outcome: "unknown", failed_step: "create_skill", creation_operation_id: operationId, intended_skill_id: id,
        });
      }
    }
    if (!resumeToken && staged?.id === id && /^[a-f0-9]{64}$/.test(staged.content_hash ?? "")) {
      scaffoldDigest = staged.content_hash;
    }
  }
  if (!options.resumeToken) options.onCreated?.(id);
  const verifiedFiles: string[] = [];
  let step = "verify_governance";
  try {
    if (!matchesGovernance(staged)) {
      throw new ApiHttpError("Review the staged skill's data classification and personal setting.", 409,
        { error_code: "skill_governance_conflict" });
    }
    step = "write_files";
    for (const file of contents) {
      const path = `/api/skill-files/content?scope=tenant_catalog&path=${encodeURIComponent(file.destinationPath)}`;
      let previous: { content: string; etag?: string } | undefined;
      try {
        previous = await destination.api.agentJSON("GET", path);
      } catch (err) {
        if (!(err instanceof ApiHttpError && err.status === 404)) throw err;
      }
      if (previous?.content !== file.content) {
        const scaffold = scaffoldDigest && file.destinationPath === `${id}/SKILL.md`;
        const untouched = scaffold && previous?.etag && createHash("sha256").update(previous.content).digest("hex") === scaffoldDigest;
        if ((scaffold && !untouched) || (resumeToken && previous && !untouched)) {
          throw new ApiHttpError(`Review the edited staged file: ${file.destinationPath}`, 409,
            {error_code: "verified_file_conflict", files: [file.destinationPath]});
        }
        if (staged?.enabled) throw new Error("An enabled destination has different content. Review it before resuming.");
        await destination.api.agentJSON(previous ? "PUT" : "POST", "/api/skill-files/content?scope=tenant_catalog",
          { path: file.destinationPath, content: file.content },
          { retryStaleSocket: false, headers: previous?.etag ? { "If-Match": previous.etag } : undefined });
        if ((await destination.api.agentJSON<{ content: string }>("GET", path)).content !== file.content) {
          throw new Error(`Verification failed for ${file.destinationPath}`);
        }
      }
      verifiedFiles.push(file.destinationPath);
    }
    step = enabled ? "restore_enabled" : "verify_files";
    if (!staged?.created_at) throw new Error("Missing creation identity for the staged skill.");
    const verifyOnly = !enabled || Boolean(resumeToken && staged.enabled === true);
    if (!enabled && staged.enabled !== false) throw new Error("Review the changed destination skill enablement.");
    await destination.api.agentJSON("POST", verifyOnly ? "/api/skills/verify-staged/governance" : "/api/skills/activate-verified/governance", {
      ...(verifyOnly && { expected_enabled: enabled }),
      skill_id: id, expected_created_at: staged.created_at, expected_governance: governance,
      files: manifest.map(file => ({path: file.destination, sha256: file.sha256})),
    }, { retryStaleSocket: false });
    step = "verify_skill";
    const verified = await destination.api.agentJSON<{ items: SkillMetadata[] }>("GET", `/api/skills?ids=${encodeURIComponent(id)}&limit=1`);
    if (!verified.items.some(skill => skill.id === id && skill.created_at === staged?.created_at && skill.enabled === enabled && matchesGovernance(skill))) {
      throw new Error("Destination skill state could not be verified.");
    }
    return { dry_run: false, ...preview, verified_files: verifiedFiles, created: { id, verified } };
  } catch (err) {
    throw new SkillCopyInterrupted(String(err), {
      destination_id: id, failed_step: step, verified_files: verifiedFiles,
      ...(err instanceof ApiHttpError && err.code === "skill_governance_conflict" && { code: err.code, expected_governance: governance }),
      ...(err instanceof ApiHttpError && err.code === "verified_file_conflict" && { code: err.code, review_files: err.files }),
      ...(staged?.created_at && { resume_token: tokenFor(staged.created_at, scaffoldDigest) }),
    });
  }
}
