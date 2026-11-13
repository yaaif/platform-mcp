import { build } from "esbuild";

// Bundled CommonJS dependencies (proper-lockfile/graceful-fs) still require
// Node builtins at runtime. Supply require in the standalone ESM artifacts.
for (const outfile of ["dist/yaaif-platform-mcp.mjs", "dist/yaaif-cursor-mcp.mjs"]) {
  await build({
    entryPoints: ["src/cli.ts"], outfile, bundle: true, platform: "node", format: "esm", packages: "bundle",
    banner: { js: 'import { createRequire as __yaaifCreateRequire } from "node:module"; const require = __yaaifCreateRequire(import.meta.url);' },
    logLevel: "info",
  });
}
