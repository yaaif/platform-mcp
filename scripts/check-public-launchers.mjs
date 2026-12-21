import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = resolve(process.argv[2]);
const readJson = async (path) => JSON.parse(await readFile(join(root, path), "utf8"));
const contract = await readJson("platform-mcp/plugin-contract.json");
const manifests = {
  cursor: "cursor-plugin/mcp.json",
  claude: "claude-plugin/.mcp.json",
  codex: "codex-plugin/plugins/yaaif-platform/.mcp.json",
  vscode: "vscode-plugin/src/mcp-entry.json",
  intellij: "jetbrains-plugin/src/main/resources/mcp-entry.json",
};
assert.deepEqual(Object.keys(manifests).sort(), Object.keys(contract.pluginVersions).sort());
const state = await mkdtemp(join(tmpdir(), "yaaif-public-launchers-"));
const env = { PATH: process.env.PATH, HOME: state, npm_config_registry: "https://registry.npmjs.org", npm_config_cache: join(state, "npm-cache") };
const run = promisify(execFile);
const npmOptions = { cwd: state, env, timeout: 90_000 };

async function checkHandshake(command, args, client, label) {
  const sdk = new Client({ name: "launcher-release-check", version: "1" });
  const transport = new StdioClientTransport({ command, args, cwd: state, env });
  try {
    await sdk.connect(transport, { timeout: 90_000 });
    assert.equal(sdk.getServerVersion()?.name, `yaaif-${client}`, label);
    const { tools } = await sdk.listTools();
    assert.ok(tools.length, `${label} returned an empty tool list`);
    console.log(`${label} started and listed ${tools.length} tools`);
  } finally {
    await sdk.close();
  }
}

try {
  const verifiedPins = new Set();
  for (const [client, path] of Object.entries(manifests)) {
    const manifest = await readJson(path);
    const entry = manifest.mcpServers?.yaaif ?? manifest;
    const pin = contract.launcherPackages?.[client] ?? contract.mcpPackage;
    assert.match(pin, /^@yaaif\/platform-mcp@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
    assert.equal(entry.command, "npx", path);
    assert.deepEqual(entry.args, ["-y", pin, "--client", client], path);
    if (!verifiedPins.has(pin)) {
      const { stdout } = await run("npm", ["view", pin, "version", "--json"], npmOptions);
      assert.equal(`@yaaif/platform-mcp@${JSON.parse(stdout)}`, pin);
      verifiedPins.add(pin);
    }
    await checkHandshake(entry.command, entry.args, client, `${client}: ${pin}`);
  }
  const wrapper = join(root, "cursor-plugin/packages/cursor-mcp");
  const { stdout } = await run("npm", ["pack", wrapper, "--json", "--ignore-scripts"], npmOptions);
  const [{ filename }] = JSON.parse(stdout);
  await run("npm", ["install", "--prefix", state, "--ignore-scripts", "--no-audit", "--no-fund", join(state, filename)], npmOptions);
  const wrapperBin = await readJson("cursor-plugin/packages/cursor-mcp/package.json");
  await checkHandshake(process.execPath, [join(state, "node_modules/@yaaif/cursor-mcp", wrapperBin.bin["yaaif-cursor-mcp"])], "cursor", "Cursor compatibility launcher");
} finally {
  await rm(state, { recursive: true, force: true });
}
