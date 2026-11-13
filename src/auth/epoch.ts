import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type AuthEpoch = { version: 1; generation: string; logged_out: boolean };
export function epochPath(home: string, authority: string): string {
  const key = createHash("sha256").update(authority.replace(/\/+$/, "").toLowerCase()).digest("hex").slice(0, 24);
  return join(home, `auth-epoch-${key}.json`);
}
export async function readEpoch(home: string, authority?: string): Promise<AuthEpoch | null> {
  if (!authority) return null;
  try {
    const value = JSON.parse(await readFile(epochPath(home, authority), "utf8")) as AuthEpoch;
    if (value.version !== 1 || typeof value.generation !== "string" || typeof value.logged_out !== "boolean") throw new Error("Invalid authentication epoch");
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export async function sessionAllowed(home: string, session: { oidc_authority?: string; auth_generation?: string; tokens?: { access_token?: string } }): Promise<boolean> {
  let authority = session.oidc_authority;
  if (!authority && session.tokens?.access_token) {
    // Older session files omitted issuer metadata; claims only locate the local
    // revocation marker here. The platform still validates the token itself.
    try {
      const claims = JSON.parse(Buffer.from(session.tokens.access_token.split(".")[1], "base64url").toString("utf8"));
      if (typeof claims.iss === "string") authority = claims.iss;
    } catch { /* Opaque legacy tokens have no issuer to infer. */ }
  }
  const epoch = await readEpoch(home, authority);
  return !epoch || (!epoch.logged_out && session.auth_generation === epoch.generation);
}
async function writeEpoch(home: string, authority: string, epoch: AuthEpoch, guard: () => void): Promise<void> {
  await mkdir(home, { recursive: true, mode: 0o700 });
  const path = epochPath(home, authority), temp = `${path}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(epoch), { mode: 0o600 });
  try { guard(); await rename(temp, path); } finally { await rm(temp, { force: true }); }
}
/** Called under the user auth lock only on an explicit new login. */
export async function beginLogin(home: string, authority: string, guard: () => void): Promise<string | undefined> {
  const epoch = await readEpoch(home, authority);
  if (epoch?.logged_out) await writeEpoch(home, authority, { ...epoch, logged_out: false }, guard);
  return epoch?.generation;
}
export async function revokeLogin(home: string, authority: string, guard: () => void): Promise<void> {
  await writeEpoch(home, authority, { version: 1, generation: randomUUID(), logged_out: true }, guard);
}
