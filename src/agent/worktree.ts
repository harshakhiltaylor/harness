// Git, run by the harness itself rather than the model. Hooks and helpers a repository could bring along stay off.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanEnv } from "../safety/sandbox.ts";

const SAFE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "commit.gpgsign=false", "-c", "protocol.ext.allow=never"];

export function git(cwd: string, ...args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const env = { ...cleanEnv(process.env), SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK, GIT_TERMINAL_PROMPT: "0" };
    execFile("git", [...SAFE, ...args], { cwd, env, maxBuffer: 20_000_000, timeout: 120_000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr.trim().split("\n").at(-1) || err.message));
      else resolve(stdout.trimEnd());
    });
  });
}

export interface Worktree {
  /** The project folder inside the copy. */
  root: string;
  /** Saves changes to a branch and removes the copy. Describes what happened, for the model. */
  finish(title: string): Promise<string>;
}

/** A separate copy of the project's last commit, so an agent can work without touching your files. */
export async function createWorktree(root: string, id: string): Promise<Worktree> {
  const top = await git(root, "rev-parse", "--show-toplevel").catch(() => {
    throw new Error("a worktree needs a git repository, and this project isn't one");
  });
  const base = await git(root, "rev-parse", "--verify", "HEAD").catch(() => {
    throw new Error("a worktree needs at least one commit");
  });
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "harness-worktree-")));
  const copy = path.join(parent, path.basename(top));
  const branch = `harness/${id}`;
  await git(top, "worktree", "add", "-q", "-b", branch, copy, base);
  // Looked up now, before the agent can touch the copy: its .git file could later point at a repository it made.
  const gitDir = await git(copy, "rev-parse", "--absolute-git-dir");
  const inCopy = (...args: string[]) => git(copy, `--git-dir=${gitDir}`, `--work-tree=${copy}`, ...args);

  return {
    root: path.join(copy, path.relative(fs.realpathSync.native(top), root)),
    async finish(title) {
      let saved = false;
      try {
        await inCopy("add", "-A");
        const stat = await inCopy("diff", "--cached", "--stat", "--no-ext-diff", "--no-textconv", base);
        const committed = (await inCopy("rev-parse", "HEAD")) !== base;
        if (stat) {
          const name = await git(top, "config", "user.name").catch(() => "");
          const identity = name ? [] : ["-c", "user.name=harness", "-c", "user.email=harness@localhost"];
          if (await inCopy("diff", "--cached", "--name-only")) await inCopy(...identity, "commit", "-q", "--no-verify", "-m", title);
        }
        saved = true;
        await git(top, "worktree", "remove", "--force", copy);
        if (stat || committed) return `The changes are on branch ${branch}, not in the project's files yet:\n${stat}`;
        await git(top, "branch", "-q", "-D", branch);
        return "It made no changes.";
      } catch (err) {
        // Never delete work that isn't on the branch.
        if (!saved) return `Couldn't save the changes to a branch: ${(err as Error).message}. They are still in ${copy}.`;
        throw err;
      } finally {
        if (saved) {
          fs.rmSync(parent, { recursive: true, force: true });
          await git(top, "worktree", "prune").catch(() => {});
        }
      }
    },
  };
}
