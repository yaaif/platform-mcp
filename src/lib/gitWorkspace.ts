import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The base64 request must fit the platform's 8 MiB body limit. */
export const BUNDLE_LIMIT = 5 * 1024 * 1024;

/** Child output is always captured: this process's stdout is the MCP channel. */
export async function runCommand(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, { cwd, env: env ?? process.env, maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
    return stdout;
  } catch (error) {
    const { stderr, message } = error as { stderr?: string; message: string };
    throw new Error((stderr?.trim() || message).slice(-2000));
  }
}

export const git = (directory: string, ...args: string[]) => runCommand("git", args, directory);

async function gitOptional(directory: string, ...args: string[]): Promise<string> {
  try { return (await git(directory, ...args)).trim(); } catch { return ""; }
}

export type LocalCommits = {
  root: string;
  commit: string;
  branch: string;
  uncommitted: string[];
};

export async function readLocalCommits(directory: string): Promise<LocalCommits> {
  const root = await gitOptional(directory, "rev-parse", "--show-toplevel");
  if (!root) throw new Error(`${directory} is not a Git checkout. Use source_checkout first and pass the directory it returns.`);
  const commit = await gitOptional(root, "rev-parse", "--verify", "HEAD^{commit}");
  if (!commit) throw new Error("There are no commits yet. Commit your work first.");
  const status = await git(root, "status", "--porcelain", "-z");
  const uncommitted: string[] = [];
  const entries = status.split("\0").filter(Boolean);
  for (let i = 0; i < entries.length; i++) {
    uncommitted.push(entries[i].slice(3));
    if (/^[RC]/.test(entries[i])) i++; // The next entry is the original name.
  }
  return { root, commit, branch: await gitOptional(root, "branch", "--show-current"), uncommitted };
}

/** Pack the commits that the platform does not have yet. */
export async function bundleCommits(root: string, known: string[]): Promise<string> {
  const base = known[0];
  if (!await gitOptional(root, "rev-parse", "--verify", base)) {
    throw new Error(`This checkout has no ${base} branch. Run source_checkout again to fetch it.`);
  }
  const excluded: string[] = [];
  for (const ref of known) if (await gitOptional(root, "rev-parse", "--verify", ref)) excluded.push(`^${ref}`);
  if ((await git(root, "rev-list", "--max-count=1", "HEAD", ...excluded)).trim() === "") {
    // Already on the review branch: send its commits again, so a retry works.
    excluded.splice(1);
    if ((await git(root, "rev-list", "--max-count=1", "HEAD", ...excluded)).trim() === "") {
      throw new Error("There are no new commits to push. Commit your changes first.");
    }
  }
  const temporary = await mkdtemp(join(tmpdir(), "yaaif-mcp-push-"));
  try {
    const file = join(temporary, "push.bundle");
    await git(root, "bundle", "create", "--quiet", file, "HEAD", ...excluded);
    const { size } = await stat(file);
    if (size > BUNDLE_LIMIT) {
      throw new Error(`The commits are ${(size / 1024 / 1024).toFixed(1)} MiB; the limit is ${BUNDLE_LIMIT / 1024 / 1024} MiB. ` +
        "Remove built files and other large files from the commits and add them to .gitignore. Removing them in a later commit is not enough.");
    }
    return (await readFile(file)).toString("base64");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

const changeKey = (branch: string) => `branch.${branch}.yaaifChange`;

export async function savedChange(root: string, branch: string): Promise<string> {
  return branch ? gitOptional(root, "config", "--local", "--get", changeKey(branch)) : "";
}

export async function saveChange(root: string, branch: string, change: string): Promise<void> {
  if (branch) await git(root, "config", "--local", changeKey(branch), change);
}

/** Record a confirmed push, as `git push` would. */
export async function recordPush(root: string, branch: string, commit: string): Promise<void> {
  await git(root, "update-ref", `refs/remotes/origin/${branch}`, commit);
}
