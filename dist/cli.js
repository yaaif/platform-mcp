#!/usr/bin/env node
import { ReauthRequiredError } from "./auth/oidc.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseBridgeClient } from "./config.js";
import { runInstallerSetup } from "./lib/installerSetup.js";
import { parseInstallAction, runInstall } from "./lib/pluginInstall.js";
import { parseSetupAction } from "./lib/installerSetup.js";
import { createMcpServer, createRuntime } from "./runtime.js";
import { guardStdioPipes } from "./lib/stdioGuard.js";
async function main() {
    const argv = process.argv.slice(2);
    if (parseInstallAction(argv)) {
        const code = await runInstall({ argv });
        process.exit(code);
    }
    const setup = parseSetupAction(argv);
    if (setup) {
        const code = await runInstallerSetup(setup, { argv });
        process.exit(code);
    }
    if (argv.includes("--refresh-session")) {
        try {
            const client = parseBridgeClient();
            if (client.id !== "opencode")
                throw new Error("Internal session refresh is only available for OpenCode");
            const runtime = await createRuntime(client);
            await runtime.auth.accessToken();
            process.stdout.write(JSON.stringify({ status: "ready" }) + "\n");
        }
        catch (error) {
            const required = error instanceof ReauthRequiredError;
            process.stdout.write(JSON.stringify({ status: required ? "reauth_required" : "temporarily_unavailable" }) + "\n");
            process.exitCode = required ? 2 : 3;
        }
        return;
    }
    const runtime = await createRuntime(parseBridgeClient());
    const server = createMcpServer(runtime);
    // A floating device-login poll must not terminate the stdio server. Node treats
    // an unhandled rejection as fatal, and OpenCode then drops every YAAIF tool.
    process.on("unhandledRejection", (err) => {
        console.error("unhandled rejection", err);
    });
    guardStdioPipes();
    const transport = new StdioServerTransport();
    await server.connect(transport);
}
main().catch((err) => {
    console.error(err);
    process.exit(1);
});
