/** The base64 request must fit the platform's 8 MiB body limit. */
export declare const BUNDLE_LIMIT: number;
/** Child output is always captured: this process's stdout is the MCP channel. */
export declare function runCommand(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv): Promise<string>;
export declare const git: (directory: string, ...args: string[]) => Promise<string>;
export type LocalCommits = {
    root: string;
    commit: string;
    branch: string;
    uncommitted: string[];
};
export declare function readLocalCommits(directory: string): Promise<LocalCommits>;
/** Pack the commits that the platform does not have yet. */
export declare function bundleCommits(root: string, known: string[]): Promise<string>;
export declare function savedChange(root: string, branch: string): Promise<string>;
export declare function saveChange(root: string, branch: string, change: string): Promise<void>;
/** Record a confirmed push, as `git push` would. */
export declare function recordPush(root: string, branch: string, commit: string): Promise<void>;
