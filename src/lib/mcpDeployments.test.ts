import assert from "node:assert/strict";
import test from "node:test";
import { deploymentLogsPath } from "./mcpDeployments.js";

test("deploymentLogsPath uses the container log route with an optional tail", () => {
  assert.equal(deploymentLogsPath("a/b", 50), "/api/mcp-deployments/a%2Fb/logs?tail=50");
  assert.equal(deploymentLogsPath("abc"), "/api/mcp-deployments/abc/logs");
});
