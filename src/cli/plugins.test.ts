import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { buildMcpServerEntry } from "../lib/pluginInstall.js";
import { createInstallPlan } from "../lib/installPlan.js";
import { checkPlugin, installOrUpdatePlugin, loadPluginContract, nativeUpdateInstruction, pluginCatalog } from "./plugins.js";

test("plugin contract matches the prepared release", async () => {
  const contract = await loadPluginContract();
  assert.equal(contract.bridgeVersion, "1.7.0");
  assert.equal(contract.mcpPackage, "@yaaif/platform-mcp@1.7.0");
  assert.match(nativeUpdateInstruction("vscode"), /Extensions view/);
});

test("Cursor source check accepts a healthy absolute MCP launch", async () => {
  const root = await mkdtemp(join(tmpdir(), "yaaif-cursor-check-"));
  try {
    await mkdir(join(root, ".cursor-plugin"), { recursive: true });
    await writeFile(join(root, ".cursor-plugin", "plugin.json"), JSON.stringify({ version: "1.7.0" }));
    await writeFile(join(root, "mcp.json"), JSON.stringify({
      mcpServers: {
        yaaif: {
          command: process.execPath,
          args: [fileURLToPath(new URL("../../src/cli.ts", import.meta.url)), "--client", "cursor"],
        },
      },
    }));
    const result = await checkPlugin({ client: "cursor", pluginSrc: root });
    assert.equal(result.ok, true, JSON.stringify(result.checks));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Claude catalog, install plan and source checks agree with the marketplace launcher pin", async () => {
  const contract = await loadPluginContract();
  const published = contract.launcherPackages?.claude ?? contract.mcpPackage;
  const catalog = await pluginCatalog();
  assert.equal(catalog.find(({ client }) => client === "claude")?.mcp_package, published);
  assert.equal(catalog.find(({ client }) => client === "codex")?.mcp_package, contract.launcherPackages?.codex ?? contract.mcpPackage);

  const root = await mkdtemp(join(tmpdir(), "yaaif-claude-check-"));
  try {
    const plan = await createInstallPlan({
      client: "claude", pluginSrc: root, pluginCacheRoot: root, offline: false, noLogin: true, force: false, cliPathExplicit: false,
    });
    assert.deepEqual(plan.launcher, { kind: "npx", bridge: published });
    await mkdir(join(root, ".claude-plugin"));
    await writeFile(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ version: contract.pluginVersions.claude }));
    for (const pin of [published, "@yaaif/platform-mcp@0.0.0"]) {
      await writeFile(join(root, ".mcp.json"), JSON.stringify({
        mcpServers: { yaaif: { command: "npx", args: ["-y", pin, "--client", "claude"] } },
      }));
      const result = await checkPlugin({ client: "claude", pluginSrc: root });
      assert.equal(result.ok, pin === published, JSON.stringify(result.checks));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("marketplace update reports native action without writing", async () => {
  const code = await installOrUpdatePlugin("update", "claude", []);
  assert.equal(code, 0);
});

test("managed offline launchers validate the executable and bridge without querying npm", async (t) => {
  const state = await mkdtemp(join(tmpdir(), "yaaif-check-offline-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const root = join(state, "plugin");
  const bridge = join(state, "bridge.mjs");
  await writeFile(bridge, "");
  for (const client of ["claude", "codex"] as const) {
    const key = `YAAIF_${client.toUpperCase()}_HOME`;
    const previous = process.env[key];
    process.env[key] = state;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
    await mkdir(join(root, `.${client}-plugin`), { recursive: true });
    await writeFile(join(root, `.${client}-plugin`, "plugin.json"), JSON.stringify({ version: (await loadPluginContract()).pluginVersions[client] }));
    for (const [nodePath, cliPath, valid] of [
      [process.execPath, bridge, true], [process.execPath, join(state, "missing"), false],
      [state, bridge, false], [process.execPath, state, false], ["node", bridge, false],
    ] as const) {
      const entry = buildMcpServerEntry({ client, offline: true, nodePath, cliPath });
      await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { yaaif: entry } }));
      const result = await checkPlugin({ client, online: true });
      assert.equal(result.ok, valid, JSON.stringify(result.checks));
      assert.equal(result.checks.some(({ name }) => name === "mcp_package_pin" || name === "npm_published"), false);
    }
  }
});

test("native plugin checks validate the local entry packaged by each IDE", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "yaaif-native-launchers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contract = await loadPluginContract();
  const bridge = join(root, "bridge.mjs");
  await writeFile(bridge, "");
  await writeFile(join(root, "package.json"), JSON.stringify({ version: contract.pluginVersions.vscode }));
  await writeFile(join(root, "build.gradle.kts"), `version = "${contract.pluginVersions.intellij}"`);
  for (const client of ["vscode", "intellij"] as const) {
    const dir = client === "vscode" ? join(root, "src") : join(root, "src/main/resources");
    await mkdir(dir, { recursive: true });
    for (const cliPath of [bridge, join(root, "missing.mjs")]) {
      await writeFile(join(dir, "mcp-entry.json"), JSON.stringify(buildMcpServerEntry({ client, offline: true, cliPath })));
      const result = await checkPlugin({ client, pluginSrc: root, online: true });
      assert.equal(result.ok, cliPath === bridge, JSON.stringify(result.checks));
      assert.equal(result.checks.some(check => check.name === "npm_published"), false);
    }
  }
});

test("online check accepts a published pin behind latest and rejects an unavailable version", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "yaaif-published-check-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const contract = await loadPluginContract();
  const pin = contract.launcherPackages?.claude ?? contract.mcpPackage;
  const version = pin.split("@").pop()!;
  await mkdir(join(root, ".claude-plugin"));
  await writeFile(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ version: contract.pluginVersions.claude }));
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { yaaif: { command: "npx", args: ["-y", pin, "--client", "claude"] } } }));
  const name = "@yaaif/platform-mcp";
  let available = true;
  const server = createServer((_req, res) => {
    const versions = available ? { [version]: { name, version } } : {};
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ name, versions: { ...versions, "99.0.0": { name, version: "99.0.0" } }, "dist-tags": { latest: "99.0.0" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  for (const [key, value] of Object.entries({
    npm_config_registry: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    npm_config_cache: join(root, "npm-cache"),
    npm_config_userconfig: join(root, "empty-npmrc"),
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const result = await checkPlugin({ client: "claude", pluginSrc: root, online: true });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
  assert.equal(result.latest_npm_version, "99.0.0");
  assert.deepEqual(result.checks.find(c => c.name === "npm_published")?.detail, { package: pin, latest: "99.0.0", update_available: true });
  available = false;
  const missing = await checkPlugin({ client: "claude", pluginSrc: root, online: true });
  assert.equal(missing.checks.find(c => c.name === "npm_published")?.ok, false);
  const differentPin = "@yaaif/platform-mcp@99.0.0";
  await writeFile(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { yaaif: { command: "npx", args: ["-y", differentPin, "--client", "claude"] } } }));
  const drift = await checkPlugin({ client: "claude", pluginSrc: root, online: true });
  assert.equal(drift.checks.find(c => c.name === "mcp_package_pin")?.ok, false);
  assert.equal(drift.checks.find(c => c.name === "npm_published")?.ok, true);
});
