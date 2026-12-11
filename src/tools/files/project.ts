// Which files belong to the project. With git, those it doesn't ignore; without, everything but the usual folders of installed and built things.
import fs from "node:fs";
import path from "node:path";
import { git } from "../../agent/worktree.ts";

const SKIPPED = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", "target", ".next", ".cache", "vendor", "Pods"]);

/** Paths from the root. Null if there are more than `max`. */
export async function projectFiles(root: string, max: number): Promise<string[] | null> {
  const files = await git(root, "ls-files", "-co", "--exclude-standard", "-z").then((out) => out.split("\0").filter(Boolean), () => walk(root, max));
  return files && files.length <= max ? files : null;
}

function walk(root: string, max: number): string[] | null {
  const files: string[] = [];
  const folders = [""];
  for (let dir = folders.pop(); dir !== undefined; dir = folders.pop()) {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true });
    } catch {} // gone, or not ours to read
    for (const e of entries) {
      if (e.isDirectory() && !SKIPPED.has(e.name)) folders.push(path.join(dir, e.name));
      else if (!e.isDirectory()) files.push(path.join(dir, e.name));
    }
    if (files.length > max) return null;
  }
  return files;
}
