import { createHash } from "node:crypto";

export type AmbientReview = Record<string, string>;

export type AmbientReviewOptions = {
  sourceTenantId?: string;
  destinationTenantId?: string;
  expectedReview?: AmbientReview;
};

// Hash each field separately so a conflict can identify what needs review without returning graph or policy contents.
export function ambientReview(fields: Record<string, unknown>): AmbientReview {
  return Object.fromEntries(Object.entries(fields).map(([field, value]) => {
    const json = JSON.stringify(value ?? null, (_key, item) =>
      item && typeof item === "object" && !Array.isArray(item)
        ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]))
        : item);
    return [field, createHash("sha256").update(json).digest("hex")];
  }));
}

export function requireAmbientReview(actual: AmbientReview, expected?: AmbientReview, kind = "Ambient") {
  if (!expected) throw new Error(`Pass the ${kind.toLowerCase()} review from a fresh copy preview before applying.`);
  const changed = [...new Set([...Object.keys(actual), ...Object.keys(expected)])].filter(key => actual[key] !== expected[key]);
  if (changed.length) throw new Error(`${kind} copy changed since review (${changed.join(", ")}). Preview again before applying.`);
}
