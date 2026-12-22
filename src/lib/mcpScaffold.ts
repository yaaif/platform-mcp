import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git, runCommand } from "./gitWorkspace.js";

export type McpKind = "server" | "desktop";
export type McpLanguage = "go" | "python";

type Template = {
  repository: string;
  port?: number;
  checks: string[];
  start: string;
};

const TEMPLATES: Record<"go" | "python" | "desktop", Template> = {
  go: {
    repository: "https://github.com/yaaif/mcp-server-templates-go.git", port: 8095,
    checks: ["gofmt -l .", "go vet ./...", "go test -race ./..."],
    start: "Replace the sample tools in internal/domain/tools.",
  },
  python: {
    repository: "https://github.com/yaaif/mcp-server-templates-py.git", port: 8096,
    checks: ["uv sync", "uv run ruff check .", "uv run ruff format --check .", "uv run mypy", "uv run pytest"],
    start: "Replace the sample tools in tools.py under src/.",
  },
  desktop: {
    repository: "https://github.com/yaaif/mcp-server-templates-desktop.git",
    checks: ["uv sync", "uv run ruff check .", "uv run ruff format --check .", "uv run mypy", "uv run pytest"],
    start: "Replace the sample tools under src/. Keep the version the same in __init__.py and yaaif-tool-package.json.",
  },
};

// Files a new repository or workspace may already hold.
const REPLACEABLE = new Set([".git", ".gitignore", "README.md", "LICENSE", "MCP.md"]);

export type ScaffoldInput = {
  name: string;
  kind: McpKind;
  language?: McpLanguage;
  destination: string;
  /** The destination is a project checkout, so it can already exist. */
  checkout?: boolean;
  /** Used by tests in place of the public template repository. */
  repository?: string;
};

export function scaffoldName(raw: string, kind: McpKind): string {
  const name = raw.replace(/-mcp-service$/, "");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error(`name must be kebab-case: ${name}`);
  if (kind === "desktop" && !/^[a-z]/.test(name)) throw new Error("A desktop tool name must start with a letter.");
  return name;
}

export async function scaffoldMcp(input: ScaffoldInput) {
  const name = scaffoldName(input.name, input.kind);
  if (input.kind === "desktop" && input.language === "go") {
    throw new Error("Desktop tools use the Python template, which builds a standalone program. There is no Go desktop template.");
  }
  const language = input.kind === "desktop" ? "python" : input.language ?? "go";
  const template = TEMPLATES[input.kind === "desktop" ? "desktop" : language];
  const { destination } = input;
  if (existsSync(destination)) {
    if (!input.checkout) throw new Error(`destination already exists: ${destination}`);
    const occupied = (await readdir(destination)).filter(file => !REPLACEABLE.has(file));
    if (occupied.length) throw new Error(`The project folder already has files (${occupied.slice(0, 5).join(", ")}). Edit them instead of adding a template.`);
  } else if (input.checkout) {
    throw new Error(`${destination} does not exist. Use source_checkout first and pass the project_directory it returns.`);
  }

  // Rename in a clean folder: the scripts skip paths that contain names such
  // as build or dist, which can be part of the destination.
  const temporary = await mkdtemp(join(tmpdir(), "yaaif-mcp-scaffold-"));
  try {
    const source = join(temporary, "template");
    await runCommand("git", ["clone", "--quiet", "--depth", "1", input.repository ?? template.repository, source], temporary);
    const commit = (await git(source, "rev-parse", "HEAD")).trim();
    await rm(join(source, ".git"), { recursive: true, force: true });
    try {
      if (input.kind === "desktop") await renameDesktop(source, name);
      else await runCommand("bash", [join(source, "scripts", "rename-service.sh"), name], source);
    } catch (error) {
      throw new Error(`The template was not added, because its rename script failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    const formatted = await formatRenamed(source, language, join(temporary, "venv"));
    await mkdir(destination, { recursive: true });
    // GitHub reads workflows only at the top of a repository.
    if (input.checkout && !await isRepositoryRoot(destination)) await rm(join(source, ".github"), { recursive: true, force: true });
    await cp(source, destination, { recursive: true });
    return { name: `${name}-mcp-service`, kind: input.kind, language, template: template.repository, template_commit: commit,
      ...(template.port && { container_port: template.port, mcp_path: "/mcp" }), checks: template.checks, start: template.start,
      ...(!formatted && { note: `Format the project before the checks: ${language === "go" ? "gofmt -w ." : "uv run ruff format ."}` }) };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

/**
 * A new name changes line lengths and the order of imports, so a renamed
 * template can fail its own format check. Formatting needs the project's tools.
 */
async function formatRenamed(source: string, language: McpLanguage, venv: string): Promise<boolean> {
  try {
    if (language === "go") await runCommand("gofmt", ["-w", "."], source);
    else await runCommand("uv", ["run", "--locked", "ruff", "format", "."], source, { ...process.env, UV_PROJECT_ENVIRONMENT: venv });
    return true;
  } catch {
    return false;
  }
}

async function renameDesktop(source: string, name: string) {
  const script = join("scripts", "rename_service.py");
  try {
    await runCommand("uv", ["--version"], source);
  } catch {
    await runCommand("python3", [script, name], source);
    return;
  }
  await runCommand("uv", ["run", "--no-project", script, name], source);
}

async function isRepositoryRoot(directory: string): Promise<boolean> {
  try { return (await git(directory, "rev-parse", "--show-toplevel")).trim() === await realpath(directory); } catch { return true; }
}
