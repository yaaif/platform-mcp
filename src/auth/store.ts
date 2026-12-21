import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { RequestContext } from "./context.js";
import { sessionAllowed } from "./epoch.js";

export type TokenSet = {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
  expiry: string;
  id_token?: string;
};

export type Session = {
  tokens: TokenSet;
  /** Issuer-wide logout generation; older profile copies stay invalid after a new login. */
  auth_generation?: string;
  tenant_id?: string;
  tenant_name?: string;
  subject?: string;
  email?: string;
  name?: string;
  /** Named platform profile used when tokens were issued. */
  profile_id?: string;
  /** OIDC authority / issuer URL at login time. */
  oidc_authority?: string;
  /** Short-lived authoring session for files_* / state local tools. */
  dev_session_id?: string;
  dev_session_context?: RequestContext;
  /** Optional agent id used with the authoring session. */
  dev_agent_id?: string;
};

function profileDirectory(profileId: string): string {
  const normalized = profileId.trim().toLowerCase();
  if (!normalized) throw new Error("profile id is required for profile session storage");
  return normalized.replace(/[^a-z0-9._-]/g, "_");
}

export class SessionStore {
  readonly path: string;

  constructor(
    readonly stateHome: string,
    readonly profileId?: string,
  ) {
    this.path = profileId
      ? join(stateHome, "profile-sessions", profileDirectory(profileId), "session.json")
      : join(stateHome, "session.json");
  }

  static forProfile(stateHome: string, profileId: string): SessionStore {
    return new SessionStore(stateHome, profileId);
  }

  async ensureHome(stateHome: string): Promise<void> {
    await mkdir(stateHome, { recursive: true, mode: 0o700 });
  }

  async load(): Promise<Session | null> {
    try {
      const session = JSON.parse(await readFile(this.path, "utf8")) as Session;
      if (this.profileId && session.profile_id && session.profile_id !== this.profileId) {
        throw new Error(`session belongs to profile ${session.profile_id}, not ${this.profileId}; login again for this server`);
      }
      return await sessionAllowed(this.stateHome, session) ? session : null;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  async save(session: Session, assertOwned: () => void = () => {}): Promise<void> {
    if (this.profileId && session.profile_id && session.profile_id !== this.profileId) {
      throw new Error(`refusing to save ${session.profile_id} session under ${this.profileId}`);
    }
    if (!await sessionAllowed(this.stateHome, session)) throw new Error("Authentication session was revoked; sign in again.");
    if (this.profileId) session.profile_id = this.profileId;
    await this.ensureHome(dirname(this.path));
    // Unique per write: parallel tool calls save the same file.
    const tmp = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(session, null, 2), { mode: 0o600 });
    try { assertOwned(); await rename(tmp, this.path); }
    finally { await rm(tmp, { force: true }); }
  }

  async clear(): Promise<void> {
    try {
      await rm(this.path);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  async migrateLegacySession(stateHome: string): Promise<boolean> {
    if (!this.profileId) return false;
    const legacyPath = join(stateHome, "session.json");
    const legacy = new SessionStore(stateHome);
    const session = await legacy.load();
    if (!session || (session.profile_id && session.profile_id !== this.profileId)) return false;
    try {
      await readFile(this.path, "utf8");
      return false;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    await this.save(session);
    return true;
  }
}
