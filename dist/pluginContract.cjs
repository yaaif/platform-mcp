"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.pluginContract = void 0;
exports.launcherPackage = launcherPackage;
// A literal require also embeds the contract in the single-file MCP bundles.
exports.pluginContract = require("../plugin-contract.json");
function launcherPackage(client) {
    return exports.pluginContract.launcherPackages?.[client] ?? exports.pluginContract.mcpPackage;
}
