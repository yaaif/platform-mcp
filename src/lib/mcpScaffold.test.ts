import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { git } from "./gitWorkspace.js";
import { scaffoldMcp, scaffoldName } from "./mcpScaffold.js";

async function template(t: TestContext, script: string) {
  const root = await mkdtemp(join(tmpdir(), "scaffold-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, "template");
  await mkdir(join(repository, "scripts"), { recursive: true });
  await mkdir(join(repository, ".github", "workflows"), { recursive: true });
  await writeFile(join(repository, ".gitignore"), "bin/\n");
  await writeFile(join(repository, ".github", "workflows", "ci.yml"), "name: CI\n");
  await writeFile(join(repository, "README.md"), "template\n");
  await writeFile(join(repository, "scripts", "rename-service.sh"), script);
  await chmod(join(repository, "scripts", "rename-service.sh"), 0o755);
  await git(repository, "init", "--quiet");
  await git(repository, "add", "-A");
  await git(repository, "-c", "user.name=T", "-c", "user.email=t@example.org", "commit", "--quiet", "-m", "template");
  return { root, repository };
}

test("scaffold keeps dotfiles, renames the template and records its commit", async t => {
  const { root, repository } = await template(t, "echo noise\necho \"$1\" > README.md\n");
  const destination = join(root, "build", "orders-mcp-service");
  const result = await scaffoldMcp({ name: "orders", kind: "server", destination, repository });
  assert.equal(await readFile(join(destination, "README.md"), "utf8"), "orders\n");
  assert.ok(existsSync(join(destination, ".gitignore")));
  assert.ok(existsSync(join(destination, ".github", "workflows", "ci.yml")));
  assert.equal(existsSync(join(destination, ".git")), false);
  assert.equal(result.template_commit, (await git(repository, "rev-parse", "HEAD")).trim());
  assert.equal(result.container_port, 8095);
  await assert.rejects(scaffoldMcp({ name: "orders", kind: "server", destination, repository }), /already exists/);
});

test("a renamed Go template is formatted", async t => {
  const { root, repository } = await template(t, "printf 'package main\\nfunc main() {\\nx := 1\\n_ = x\\n}\\n' > main.go\n");
  const destination = join(root, "orders");
  const bin = join(root, "bin");
  await mkdir(bin);
  await writeFile(join(bin, "gofmt"), "#!/bin/sh\n[ \"$*\" = '-w .' ] && echo '// formatted' >> main.go\n");
  await chmod(join(bin, "gofmt"), 0o755);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = `${bin}:${path}`;
  const result = await scaffoldMcp({ name: "orders", kind: "server", destination, repository });
  assert.match(await readFile(join(destination, "main.go"), "utf8"), /formatted/);
  assert.equal("note" in result, false);
  await writeFile(join(bin, "gofmt"), "#!/bin/sh\nexit 1\n");
  const unformatted = await scaffoldMcp({ name: "orders", kind: "server", destination: join(root, "second"), repository });
  assert.match(String(unformatted.note), /gofmt -w/);
});

test("scaffold fills an empty checkout folder and refuses one with files", async t => {
  const { root, repository } = await template(t, "true\n");
  const checkout = join(root, "checkout");
  const project = join(checkout, "servers", "orders");
  await mkdir(project, { recursive: true });
  await git(checkout, "init", "--quiet");
  await scaffoldMcp({ name: "orders", kind: "server", destination: project, checkout: true, repository });
  assert.ok(existsSync(join(project, ".gitignore")));
  assert.equal(existsSync(join(project, ".github")), false, "workflows have no effect below the repository root");
  await assert.rejects(scaffoldMcp({ name: "orders", kind: "server", destination: project, checkout: true, repository }), /already has files/);
  const whole = join(root, "whole");
  await mkdir(whole);
  await git(whole, "init", "--quiet");
  await writeFile(join(whole, "README.md"), "created by the Git provider\n");
  await scaffoldMcp({ name: "orders", kind: "server", destination: whole, checkout: true, repository });
  assert.ok(existsSync(join(whole, ".github", "workflows", "ci.yml")));
  assert.ok(existsSync(join(whole, ".git")));
});

test("a failed rename leaves nothing behind", async t => {
  const { root, repository } = await template(t, "echo 'already renamed?' >&2\nexit 1\n");
  const destination = join(root, "orders");
  await assert.rejects(scaffoldMcp({ name: "orders", kind: "server", destination, repository }), /already renamed\?/);
  assert.equal(existsSync(destination), false);
});

test("scaffold validates names and languages", async () => {
  assert.equal(scaffoldName("orders-mcp-service", "server"), "orders");
  assert.throws(() => scaffoldName("../x", "server"), /kebab-case/);
  assert.throws(() => scaffoldName("3d-tool", "desktop"), /start with a letter/);
  await assert.rejects(scaffoldMcp({ name: "x", kind: "desktop", language: "go", destination: "/nonexistent" }), /no Go desktop template/);
});
