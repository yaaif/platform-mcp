import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { AuthClient } from "../auth/oidc.js";
import type { Config } from "../config.js";
import { writePackageArtifact } from "../lib/packageRegistry.js";
import { ApiClient, boundedErrorText, ApiHttpError } from "./http.js";

test("a completed package upload with a lost response reaches the registry once", async t => {
  let uploads = 0;
  const registry = createServer(async (req, res) => {
    if (req.method === "PUT") {
      for await (const _chunk of req) { /* Accept the entire archive before dropping the response. */ }
      uploads++;
      req.socket.destroy();
    } else res.end("{}");
  });
  await new Promise<void>(resolve => registry.listen(0, "127.0.0.1", resolve));
  t.after(() => { registry.closeAllConnections(); return new Promise<void>(resolve => registry.close(() => resolve())); });
  const api = new ApiClient({ apiBaseUrl: `http://127.0.0.1:${(registry.address() as AddressInfo).port}` } as Config,
    { accessToken: async () => ({ token: "fixture", session: { tenant_id: "t" } }) } as AuthClient);
  await api.apiJSON("GET", "/warm");
  await assert.rejects(writePackageArtifact(api, "pkg", 2, "1", "absent",
    {platform: "linux", entrypoint: "server", archive_format: "zip"}, {filename: "server.zip", body: Buffer.from("fixture")}));
  assert.equal(uploads, 1);
});

test("short error bodies pass through trimmed", () => {
  assert.equal(boundedErrorText("  not found\n"), "not found");
});

test("long error bodies are cut and say how much", () => {
  const out = boundedErrorText(`<html>${"x".repeat(5000)}</html>`);
  assert.ok(out.length < 560);
  assert.match(out, /^<html>x+/);
  assert.match(out, /\[truncated \d+ chars\]$/);
});


test("structured diagnostics cannot create unbounded tool error output", () => {
  const error = new ApiHttpError("bounded",422,{error_code:"x".repeat(200),details:Array.from({length:100},()=>"d".repeat(3000)),files:Array.from({length:100},()=>"p".repeat(900))});
  assert.equal(error.code!.length,128);
  assert.equal(error.details.length,50);
  assert.equal(error.details[0].length,1000);
  assert.equal(error.files.length,50);
  assert.equal(error.files[0].length,512);
});
