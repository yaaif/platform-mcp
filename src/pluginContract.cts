import type { BridgeClient } from "./config.js";

export type PluginContract = {
  contractVersion: number;
  bridgeVersion: string;
  mcpPackage: string;
  launcherPackages?: Partial<Record<BridgeClient, string>>;
  pluginVersions: Record<string, string>;
};

// A literal require also embeds the contract in the single-file MCP bundles.
export const pluginContract: PluginContract = require("../plugin-contract.json");

export function launcherPackage(client: BridgeClient): string {
  return pluginContract.launcherPackages?.[client] ?? pluginContract.mcpPackage;
}
