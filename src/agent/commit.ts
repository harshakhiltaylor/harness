// One commit for each request, with only the files it changed. What you were in the middle of yourself is left alone.
import path from "node:path";
import { redact } from "../safety/text.ts";
import { git } from "./worktree.ts";

/** Files with changes that aren't committed, from the root of the project. Null if this isn't a repository with a commit. */
export async function uncommitted(root: string): Promise<Set<string> | null> {
  try {
    await git(root, "rev-parse", "--verify", "HEAD");
    const prefix = await git(root, "rev-parse", "--show-prefix");
    const [tracked, added] = await Promise.all([
      git(root, "diff", "HEAD", "--name-only", "-z", "--no-ext-diff", "--no-textconv"),
      git(root, "ls-files", "-o", "--exclude-standard", "-z"), // these are from the folder we're in
    ]);
    return new Set([...tracked.split("\0").filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length)), ...added.split("\0")].filter(Boolean));
  } catch {
    return null;
  }
}

/** Commits these files and no others, even if something else is staged. Says what it did. */
export async function commitFiles(root: string, files: string[], before: Set<string>, request: string): Promise<string | null> {
  const now = await uncommitted(root);
  const changed = files.map((f) => path.relative(root, f)).filter((f) => now?.has(f));
  const mine = changed.filter((f) => !before.has(f));
  const left = changed.length - mine.length;
  const why = left ? ` ${left} file${left > 1 ? "s" : ""} left out: you had changes of your own in ${left > 1 ? "them" : "it"}.` : "";
  if (!mine.length) return left ? `Not committed.${why}` : null;
  const [first = "", ...rest] = redact(request.trim()).split("\n");
  const subject = first.length > 72 ? `${first.slice(0, 69).replace(/\s+\S*$/, "")}...` : first;
  const body = [...(first.length > 72 ? [first] : []), ...rest].join("\n").trim();
  const prefix = await git(root, "rev-parse", "--show-prefix");
  const named = mine.map((f) => `:(top,literal)${prefix}${f}`);
  await git(root, "add", "--", ...named);
  await git(root, "commit", "-q", "--no-verify", "-m", body ? `${subject || "Change files"}\n\n${body.slice(0, 2000)}` : subject || "Change files", "--only", "--", ...named);
  return `Committed ${mine.length} file${mine.length > 1 ? "s" : ""}: ${subject}.${why}`;
}
