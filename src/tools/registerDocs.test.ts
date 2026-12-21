import assert from "node:assert/strict";
import test from "node:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Ctx } from "./ctx.js";
import { excerptAround, rankDocPages, registerDocsTools } from "./registerDocs.js";

test("rankDocPages prefers a title hit and clips the excerpt", () => {
  const long = `${"intro ".repeat(80)}ambient workflow runs stay on the worker. ${"tail ".repeat(80)}`;
  const hits = rankDocPages(
    [
      { slug: "agents", title: "Agents", markdown: "An ambient workflow is mentioned once." },
      { slug: "workflows", title: "Ambient workflows", markdown: long },
    ],
    "ambient workflow",
  );
  assert.equal(hits[0]?.slug, "workflows");
  assert.ok((hits[0]?.score ?? 0) > (hits[1]?.score ?? 0));
  assert.ok((hits[0]?.excerpt.length ?? 0) < long.length);
  assert.match(hits[0]?.excerpt ?? "", /ambient workflow/);
  assert.match(hits[0]?.excerpt ?? "", /^…/);
});

test("rankDocPages omits pages with no hit", () => {
  const hits = rankDocPages(
    [{ slug: "getting-started", title: "Getting started", markdown: "Install the desktop app." }],
    "sap odata",
  );
  assert.deepEqual(hits, []);
});

test("excerptAround keeps a short page intact", () => {
  assert.equal(excerptAround("Sign in, then open Documentation.", "sign"), "Sign in, then open Documentation.");
});

type RegisteredTool = {
  handler: (args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  }>;
};

function registerTools(docsJSON: Ctx["api"]["docsJSON"], cfg = {docsBaseUrl: "https://original.test/docs"}): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    registerTool(name: string, _definition: unknown, handler: RegisteredTool["handler"]) {
      tools.set(name, { handler });
    },
  } as unknown as McpServer;
  registerDocsTools(server, { cfg, api: { docsJSON } } as Ctx);
  return tools;
}

test("yaaif_docs_search lists the current version without fetching pages", async () => {
  const calls: string[] = [];
  const tools = registerTools(async (_method, path) => {
    calls.push(path);
    return {
      version: "1.4.0",
      platform_version: "1.4.6",
      pages: [{ slug: "getting-started", title: "Getting started" }],
    };
  });
  const result = await tools.get("yaaif_docs_search")!.handler({});
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {
    version: "1.4.0",
    platform_version: "1.4.6",
    docs_endpoint: "https://original.test/docs",
    pages: [{ slug: "getting-started", title: "Getting started" }],
  });
  assert.deepEqual(calls, ["/api/manifest"]);
});

test("yaaif_docs_page returns markdown for the requested slug", async () => {
  const tools = registerTools(async (_method, path) => {
    assert.equal(path, "/api/page?page=getting-started");
    return {
      version: "1.4.0",
      slug: "getting-started",
      title: "Getting started",
      markdown: "# Getting started\n\nOpen the admin UI.",
    };
  });
  const result = await tools.get("yaaif_docs_page")!.handler({ page: "getting-started" });
  assert.equal(result.structuredContent?.version, "1.4.0");
  assert.match(String(result.structuredContent?.markdown), /admin UI/);
  assert.equal(result.structuredContent?.truncated, false);
});

test("docs search checks the full version with bounded requests and discloses missing pages", async () => {
  const pages = Array.from({length: 40}, (_, index) => ({slug: `page-${index}`, title: `Page ${index}`}));
  let inFlight = 0;
  let peak = 0;
  const tools = registerTools(async (_method, path) => {
    if (path === "/api/manifest") return {version: "2.1.0", pages};
    const url = new URL(path, "https://fixture.test");
    const slug = url.searchParams.get("page");
    assert.equal(url.searchParams.get("version"), "2.1.0");
    peak = Math.max(peak, ++inFlight);
    await new Promise<void>(resolve => setImmediate(resolve));
    inFlight--;
    if (slug === "page-12") throw new Error("page unavailable");
    return {version: "2.1.0", slug, markdown: slug === "page-39" ? "How to redeploy." : "Documentation"};
  });
  const result = await tools.get("yaaif_docs_search")!.handler({q: "redeploy"});
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent?.matches?.map(item => item.slug), ["page-39"]);
  assert.deepEqual(result.structuredContent?.coverage, {complete: false, searched: 39, total: 40, unavailable: ["page-12"]});
  assert.ok(peak > 1 && peak <= 6);
});

test("docs search and its page call reject a switch to an installation with the same version", async () => {
  const original = "https://original.test/docs";
  const cfg = {docsBaseUrl: original};
  let switchDuringSearch = true;
  let pageReads = 0;
  const tools = registerTools(async (_method, path, opts) => {
    assert.equal(opts?.expectedDocsEndpoint, original);
    if (path === "/api/manifest") return {version: "2.1.0", pages: [{slug: "guide"}]};
    pageReads++;
    if (switchDuringSearch) cfg.docsBaseUrl = "https://other.test/docs";
    return {version: "2.1.0", slug: "guide", markdown: "redeploy"};
  }, cfg);
  const search = tools.get("yaaif_docs_search")!.handler;
  assert.equal((await search({q: "redeploy"})).structuredContent?.code, "docs_scope_changed");
  cfg.docsBaseUrl = original;
  switchDuringSearch = false;
  const result = await search({q: "redeploy"});
  const {page_call} = result.structuredContent?.matches[0];
  assert.deepEqual(page_call.arguments, {page: "guide", version: "2.1.0", expected_docs_endpoint: original});
  const page = tools.get(page_call.name)!.handler;
  cfg.docsBaseUrl = "https://other.test/docs";
  assert.equal((await page(page_call.arguments)).structuredContent?.code, "docs_scope_changed");
  assert.equal(pageReads, 2);
  cfg.docsBaseUrl = original;
  assert.equal((await page(page_call.arguments)).structuredContent?.markdown, "redeploy");
  assert.equal(pageReads, 3);
});
