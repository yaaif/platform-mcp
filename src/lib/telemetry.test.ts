import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Ctx } from "../tools/ctx.js";
import { registerOpsSupportTools } from "../tools/registerOpsSupport.js";
import { captureTools } from "../tools/toolRegistry.js";
import { redactSecrets, TelemetryStore } from "./telemetry.js";

test("redactSecrets masks token-like keys", () => {
  const out = redactSecrets({
    access_token: "secret",
    nested: { refresh_token: "r", ok: 1 },
    Authorization: "Bearer x",
  }) as Record<string, unknown>;
  assert.equal(out.access_token, "[redacted]");
  assert.equal((out.nested as Record<string, unknown>).refresh_token, "[redacted]");
  assert.equal((out.nested as Record<string, unknown>).ok, 1);
  assert.equal(out.Authorization, "[redacted]");
});

test("concurrent bridge processes preserve every telemetry increment", async t => {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-counter-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  await store.setEnabled(true);
  const worker = `
    const { TelemetryStore } = await import(process.argv[1]);
    const store = new TelemetryStore(process.argv[2]);
    await Promise.all(Array.from({ length: 20 }, () => store.increment("calls")));
  `;
  await Promise.all(Array.from({ length: 3 }, () => promisify(execFile)(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e", worker, new URL("./telemetry.ts", import.meta.url).href, dir,
  ])));
  assert.equal((await store.load()).counters.calls, 60);
  await store.setEnabled(false);
  await store.increment("calls");
  assert.equal((await store.load()).counters.calls, 60);
});

test("a failed telemetry write leaves the tool result usable and cleans up its files", async t => {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-write-error-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TelemetryStore(dir);
  // A directory at the file path makes the final rename fail on every platform.
  await mkdir(store.path);
  t.mock.method(store, "load", async () => ({ enabled: true, counters: {} }));
  let pending: Promise<void> | undefined;
  const ctx = {
    cfg: { apiBaseUrl: "https://fixture.invalid" },
    api: { agentJSON: async () => ({ summary: "fixture" }) },
    telemetry: { increment: (name: string) => (pending = store.increment(name)) },
  } as unknown as Ctx;
  const registry = captureTools(server => registerOpsSupportTools(server, ctx));
  const result = await registry.get("yaaif_ops_analyze")!.handler({ session_id: "fixture" }, {} as never);
  assert.notEqual(result.isError, true);
  assert.ok(pending);
  await pending;
  assert.deepEqual(await readdir(dir), ["telemetry.json"]);
});
