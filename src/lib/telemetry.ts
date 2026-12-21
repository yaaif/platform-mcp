import { randomUUID } from "node:crypto";
import lockfile from "proper-lockfile";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type TelemetryState = {
  enabled: boolean;
  counters: Record<string, number>;
  updated_at?: string;
};

export class TelemetryStore {
  readonly path: string;

  constructor(private readonly stateHome: string) {
    this.path = join(stateHome, "telemetry.json");
  }

  async load(): Promise<TelemetryState> {
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as TelemetryState;
      return {
        enabled: Boolean(raw.enabled),
        counters: raw.counters && typeof raw.counters === "object" ? raw.counters : {},
        updated_at: raw.updated_at,
      };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return { enabled: false, counters: {} };
      }
      throw err;
    }
  }

  private async withWriteLock<T>(run: (checkLock: () => void) => Promise<T>): Promise<T> {
    await mkdir(this.stateHome, { recursive: true, mode: 0o700 });
    let lockError: Error | undefined;
    const release = await lockfile.lock(this.path, {
      realpath: false, stale: 30_000,
      retries: { retries: 120, minTimeout: 5, maxTimeout: 100, factor: 1.3, randomize: true },
      onCompromised: error => { lockError = error; },
    });
    try {
      return await run(() => { if (lockError) throw lockError; });
    } finally {
      await release();
    }
  }

  private async write(state: TelemetryState, checkLock: () => void): Promise<void> {
    const next = { ...state, updated_at: new Date().toISOString() };
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600, flag: "wx" });
      checkLock();
      await rename(tmp, this.path);
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async save(state: TelemetryState): Promise<void> {
    await this.withWriteLock(check => this.write(state, check));
  }

  async setEnabled(enabled: boolean): Promise<TelemetryState> {
    return this.withWriteLock(async check => {
      const state = await this.load();
      state.enabled = enabled;
      await this.write(state, check);
      return state;
    });
  }

  async increment(name: string, by = 1): Promise<void> {
    try {
      // Keep disabled clients from creating a state directory or lock on tool calls.
      if (!(await this.load()).enabled) return;
      await this.withWriteLock(async check => {
        const state = await this.load();
        if (!state.enabled) return;
        state.counters[name] = (state.counters[name] ?? 0) + by;
        await this.write(state, check);
      });
    } catch {
      // Tool handlers submit optional counters in the background.
    }
  }
}

/** Redact secrets from objects before logging or returning diagnostics. */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const key = k.toLowerCase();
    if (
      key.includes("token") ||
      key.includes("secret") ||
      key.includes("password") ||
      key.includes("authorization") ||
      key.includes("refresh") ||
      key === "id_token" ||
      key === "access_token"
    ) {
      out[k] = typeof v === "string" && v ? "[redacted]" : v;
    } else {
      out[k] = redactSecrets(v);
    }
  }
  return out;
}
