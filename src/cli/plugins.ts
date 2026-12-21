import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gt as versionIsNewer, valid as validVersion } from "semver";
import { clientDescriptor, loadConfig, type BridgeClient } from "../config.js";
import { launcherPackage, type PluginContract } from "../pluginContract.cjs";
import {
  collectInstallHealth,
  cursorPluginDest,
  readPluginVersion,
  resolveMcpJsonPath,
  runInstall,
  verifyInstall,
  type InstallHealthCheck,
} from "../lib/pluginInstall.js";

export type { PluginContract } from "../pluginContract.cjs";

const execFileAsync = promisify(execFile);
export const PLUGIN_CLIENTS: BridgeClient[] = ["cursor", "claude", "codex", "vscode", "intellij", "opencode"];

export async function loadPluginContract(): Promise<PluginContract> {
  const path = fileURLToPath(new URL("../../plugin-contract.json", import.meta.url));
  return JSON.parse(await readFile(path, "utf8")) as PluginContract;
}

export function nativeUpdateInstruction(client: BridgeClient): string {
  switch (client) {
    case "cursor": return "Cursor → Plugins → yaaif → Update, then reload the window.";
    case "claude": return "Update yaaif-platform from the yaaif Claude marketplace, then start a new session.";
    case "codex": return "Update yaaif-platform from the configured Codex marketplace, then start a new task.";
    case "vscode": return "Update YAAIF Platform from the VS Code Extensions view, then reload the window.";
    case "intellij": return "Update YAAIF Platform from JetBrains Marketplace, then restart the IDE.";
    case "opencode": return "Redeploy the YAAIF OpenCode sidecar with the desired platform-mcp image/package.";
  }
}

export async function pluginCatalog() {
  const contract = await loadPluginContract();
  return PLUGIN_CLIENTS.map((client) => ({
    client,
    plugin_version: contract.pluginVersions[client] ?? null,
    mcp_package: launcherPackage(client),
    native_update: nativeUpdateInstruction(client),
  }));
}

async function readJson(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

async function sourceVersion(client: BridgeClient, root: string): Promise<string> {
  if (client === "cursor") return readPluginVersion(root);
  if (client === "claude") {
    return String((await readJson(join(root, ".claude-plugin", "plugin.json"))).version ?? "");
  }
  if (client === "codex") {
    const nested = join(root, "plugins", "yaaif-platform", ".codex-plugin", "plugin.json");
    return String((await readJson(existsSync(nested) ? nested : join(root, ".codex-plugin", "plugin.json"))).version ?? "");
  }
  if (client === "vscode") return String((await readJson(join(root, "package.json"))).version ?? "");
  if (client === "intellij") {
    const text = await readFile(join(root, "build.gradle.kts"), "utf8");
    return text.match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? "";
  }
  return "";
}

async function legacyNativeSourcePin(client: BridgeClient, root: string): Promise<string> {
  // Older native plugin checkouts embed the launcher in source.
  let path = "";
  if (client === "vscode") path = join(root, "src", "extension.ts");
  if (client === "intellij") path = join(root, "src", "main", "kotlin", "ai", "yaaif", "jetbrains", "ConfigureMcpBridgeAction.kt");
  if (!path || !existsSync(path)) return "";
  const text = await readFile(path, "utf8");
  return text.match(/@yaaif\/platform-mcp@[0-9]+\.[0-9]+\.[0-9]+/)?.[0] ?? "";
}

export async function checkPlugin(options: {
  client: BridgeClient;
  pluginSrc?: string;
  online?: boolean;
}): Promise<{ client: BridgeClient; ok: boolean; checks: InstallHealthCheck[]; version?: string; expected_version?: string; mcp_package?: string; latest_npm_version?: string; native_update?: string }> {
  const contract = await loadPluginContract();
  const expectedPackage = launcherPackage(options.client);
  let root = options.pluginSrc && resolve(options.pluginSrc);
  if (!root && options.client === "cursor") root = cursorPluginDest();
  if (!root && (options.client === "claude" || options.client === "codex")) {
    root = join(loadConfig(clientDescriptor(options.client)).stateHome, "plugin");
  }
  const checks: InstallHealthCheck[] = [];
  let version = "";
  let mcpPackage = "";
  if (options.client === "opencode") {
    checks.push({
      name: "deployment_model",
      ok: true,
      detail: { managed_by: "YAAIF OpenCode sidecar", update: nativeUpdateInstruction(options.client) },
    });
    checks.push(...collectInstallHealth({ client: options.client }));
  } else if (root && existsSync(root)) {
    version = await sourceVersion(options.client, root);
    checks.push({
      name: "plugin_version",
      ok: version === contract.pluginVersions[options.client],
      detail: { actual: version || "unknown", expected: contract.pluginVersions[options.client] ?? null },
    });
    const nativeEntryPath = options.client === "vscode" ? join(root, "src", "mcp-entry.json")
      : options.client === "intellij" ? join(root, "src", "main", "resources", "mcp-entry.json") : undefined;
    if (nativeEntryPath && !existsSync(nativeEntryPath)) {
      mcpPackage = await legacyNativeSourcePin(options.client, root);
      checks.push({ name: "mcp_package_pin", ok: mcpPackage === expectedPackage, detail: { actual: mcpPackage, expected: expectedPackage } });
      checks.push(...collectInstallHealth({ client: options.client }));
    } else {
      const mcpPath = nativeEntryPath ?? resolveMcpJsonPath(options.client, root);
      const mcp = await readJson(mcpPath);
      const entry = (nativeEntryPath ? mcp : (mcp.mcpServers as Record<string, unknown> | undefined)?.yaaif) as
        { command?: string; args?: string[] } | undefined;
      if (entry?.command === "npx") {
        mcpPackage = entry.args?.find((arg) => arg.startsWith("@yaaif/platform-mcp@")) ?? "";
        checks.push({ name: "mcp_package_pin", ok: mcpPackage === expectedPackage, detail: { actual: mcpPackage, expected: expectedPackage } });
      }
      if (options.client === "cursor") checks.push(...await verifyInstall({ client: options.client, cursorDest: root }));
      else checks.push(...collectInstallHealth({ client: options.client, mcpJsonPath: mcpPath }));
    }
  } else {
    checks.push({
      name: "plugin_source",
      ok: false,
      detail: { path: root ?? null, hint: "Pass --plugin-src DIR for this client, or update through the native marketplace." },
    });
  }
  let latest: string | undefined;
  const pinnedVersion = mcpPackage.slice("@yaaif/platform-mcp@".length);
  if (options.online && validVersion(pinnedVersion) === pinnedVersion) {
    try {
      const { stdout } = await execFileAsync("npm", ["view", mcpPackage, "version", "dist-tags.latest", "--json"], { timeout: 20_000 });
      const metadata = JSON.parse(stdout);
      latest = metadata["dist-tags.latest"];
      checks.push({
        name: "npm_published",
        ok: mcpPackage === `@yaaif/platform-mcp@${metadata.version}`,
        detail: { package: mcpPackage, latest, update_available: !!latest && versionIsNewer(latest, metadata.version) },
      });
    } catch (error) {
      checks.push({ name: "npm_published", ok: false, detail: { package: mcpPackage, error: String(error) } });
    }
  }
  return {
    client: options.client,
    ok: checks.every((check) => check.ok),
    checks,
    version,
    expected_version: contract.pluginVersions[options.client],
    mcp_package: mcpPackage,
    latest_npm_version: latest,
    native_update: nativeUpdateInstruction(options.client),
  };
}

export async function installOrUpdatePlugin(
  action: "install" | "update",
  client: BridgeClient,
  argv: string[],
): Promise<number> {
  const sourceIndex = argv.findIndex((arg) => arg === "--plugin-src" || arg.startsWith("--plugin-src="));
  const sourcePath = sourceIndex < 0
    ? undefined
    : argv[sourceIndex] === "--plugin-src" ? argv[sourceIndex + 1] : argv[sourceIndex].slice("--plugin-src=".length);
  const hasSource = sourceIndex >= 0;
  const dryRun = argv.includes("--dry-run");
  if (hasSource && !sourcePath) throw new Error("--plugin-src requires a directory");
  if (action === "update" && client === "opencode" && !dryRun) {
    const result = sourcePath ? await checkPlugin({ client, pluginSrc: sourcePath }) : undefined;
    process.stdout.write(`${JSON.stringify({ client, updated: false, source_check: result, native_update_required: true, instructions: nativeUpdateInstruction(client) }, null, 2)}\n`);
    return result && !result.ok ? 1 : 0;
  }
  if (action === "update" && (client === "claude" || client === "codex") && !hasSource && !dryRun) {
    process.stdout.write(`${JSON.stringify({ client, updated: false, native_update_required: true, instructions: nativeUpdateInstruction(client) }, null, 2)}\n`);
    return 0;
  }
  const forwarded = ["--client", client, ...argv];
  if (action === "update" && !forwarded.includes("--no-login")) forwarded.push("--no-login");
  return await runInstall({ argv: forwarded });
}
