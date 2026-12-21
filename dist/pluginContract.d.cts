import type { BridgeClient } from "./config.js";
export type PluginContract = {
    contractVersion: number;
    bridgeVersion: string;
    mcpPackage: string;
    launcherPackages?: Partial<Record<BridgeClient, string>>;
    pluginVersions: Record<string, string>;
};
export declare const pluginContract: PluginContract;
export declare function launcherPackage(client: BridgeClient): string;
