import assert from "node:assert/strict";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

// The demo copies a single .mjs file into its container. Running dist/cli.js
// beside node_modules cannot detect CommonJS builtin-loading failures there.
for (const bundle of ["yaaif-platform-mcp.mjs", "yaaif-cursor-mcp.mjs"]) {
  test(`standalone ${bundle} starts and reuses a device code without node_modules`, {
    skip: process.env.YAAIF_BUNDLE_SMOKE !== "1",
  }, async () => {
    let starts = 0;
    const catalogRequests: string[] = [];
    const server = http.createServer((req, res) => {
      if (req.url?.includes("/api/")) catalogRequests.push(req.url);
      req.resume(); req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url?.endsWith("/auth/device")) {
          starts++;
          res.end(JSON.stringify({ device_code: "test-device", user_code: "TEST", verification_uri: "http://example.invalid/device", expires_in: 30, interval: 5 }));
        } else { res.statusCode = 400; res.end(JSON.stringify({ error: "authorization_pending" })); }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const authority = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const home = await mkdtemp(join(tmpdir(), "yaaif-standalone-bundle-"));
    const executable = join(home, bundle);
    await copyFile(fileURLToPath(new URL(`../../dist/${bundle}`, import.meta.url)), executable);
    const clients: Client[] = [];
    const connect = async () => {
      const transport = new StdioClientTransport({ command: process.execPath, args: [executable, "--client", "opencode"], cwd: home,
        env: { ...process.env, YAAIF_OPENCODE_HOME: join(home, "state"), YAAIF_PLATFORM_LOCKED: "1",
          YAAIF_OIDC_AUTHORITY: authority, YAAIF_API_BASE_URL: authority, YAAIF_PLATFORM_PROFILE: "bundle-test" }, stderr: "pipe" });
      const client = new Client({ name: "standalone-bundle-smoke", version: "1.0.0" });
      clients.push(client); await client.connect(transport); return client;
    };
    try {
      const firstClient = await connect();
      for (const dry_run of [true, false]) {
        for (const [source_profile_id, destination_profile_id] of [["other", "bundle-test"], ["bundle-test", "other"]]) {
          const result = await firstClient.callTool({ name: "yaaif_migration", arguments: {action:"skill_copy",
            arguments: {source_profile_id, destination_profile_id, skill_id:"demo", new_skill_id:"copy", dry_run, confirm:!dry_run, ...(!dry_run && {expected_review: {files: "0".repeat(64)}})}} });
          assert.equal(result.isError,true);
          assert.match(JSON.stringify(result.content), /profile bundle-test.*'other' cannot be used/);
        }
      }
      assert.deepEqual(catalogRequests, []);
      const first = await firstClient.callTool({ name: "yaaif_login_device", arguments: {} });
      assert.equal(first.isError, undefined); assert.equal(first.structuredContent?.status, "pending");
      await firstClient.close();
      const resumed = await connect();
      const next = await resumed.callTool({ name: "yaaif_login_device", arguments: {} });
      assert.equal(next.isError, undefined); assert.equal(next.structuredContent?.attempt_id, first.structuredContent?.attempt_id);
      assert.equal(starts, 1);
    } finally {
      await Promise.allSettled(clients.map((client) => client.close()));
      server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(home, { recursive: true, force: true });
    }
  });
}
