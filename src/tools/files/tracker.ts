// Finds out what a command changed in the project, so that can be undone too. The project is compared with how it was before.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { git } from "../../agent/worktree.ts";
import { isProtected, isSecret } from "../../safety/paths.ts";

const MAX_FILES = 10_000;
const MAX_FILE = 1_000_000;
const MAX_TOTAL = 64_000_000;
/** More than this in one command is a checkout or an installation, and not something to take back file by file. */
const MAX_CHANGED = 200;
const MAX_SAVED = 20_000_000;
const SKIPPED = new Set([".git", "node_modules", ".venv", "venv", "__pycache__", "dist", "build", "target", ".next", ".cache", "vendor", "Pods"]);

export interface Found {
  file: string;
  before: Buffer | null; // null: it didn't exist
  content: Buffer | null; // null: it's gone
  mode: number;
}
interface Known {
  stamp: string;
  mode: number;
  /** Null if it's not a normal file, or too big to keep. */
  content: Buffer | null;
}

export class Tracker {
  private root: string;
  /** The project's files as last seen. Kept between commands, so only files that changed are read again. */
  private known = new Map<string, Known>();
  /** Commands at work now. Those that overlap share one comparison, made when the last one ends. */
  private active = 0;
  private started = 0;
  private starting: Promise<boolean> | null = null;

  constructor(root: string) {
    this.root = root;
  }

  /** Call before a command. False if this project can't be tracked. */
  async start(): Promise<boolean> {
    if (this.active++ === 0) {
      this.starting = this.look().then((now) => {
        this.known = now ?? new Map();
        this.started = Date.now();
        return now !== null;
      }, () => false);
    }
    return this.starting!;
  }

  /** Call after it. `missed` counts changed files that can't be brought back. Null while another command is still at work. */
  async finish(): Promise<{ found: Found[]; missed: number } | null> {
    if (--this.active > 0) return null;
    if (!(await this.starting)) return { found: [], missed: 0 };
    const before = this.known;
    const now = await this.look();
    if (!now) return { found: [], missed: 1 };
    const found: Found[] = [];
    let missed = 0;
    // Files that are no longer listed may be ignored now rather than gone.
    for (const file of before.keys()) if (!now.has(file)) {
      const still = this.examine(file, before.get(file));
      if (still) now.set(file, still);
    }
    for (const file of new Set([...before.keys(), ...now.keys()])) {
      const [old, fresh] = [before.get(file), now.get(file)];
      if (old?.stamp === fresh?.stamp) continue;
      // It was there before, but ignored or not listed. Taking this for a new file would mean deleting it later.
      const appeared = !old && fs.lstatSync(file, { throwIfNoEntry: false })!.ctimeMs < this.started;
      if (appeared) continue;
      if ((old && !old.content) || (fresh && !fresh.content)) missed++;
      else if (!old || !fresh || !old.content!.equals(fresh.content!)) {
        found.push({ file, before: old?.content ?? null, content: fresh?.content ?? null, mode: (old ?? fresh)!.mode });
      }
    }
    this.known = now;
    const size = found.reduce((sum, f) => sum + (f.before?.length ?? 0) + (f.content?.length ?? 0), 0);
    return found.length > MAX_CHANGED || size > MAX_SAVED ? { found: [], missed: found.length + missed } : { found, missed };
  }

  /** A file tool is about to change a file while a command is at work. Gives what the command did to it until now, which has to be undone after the edit. */
  beforeEdit(file: string, content: Buffer | null): Found | null {
    const old = this.known.get(file);
    if (!this.active || (old && !old.content)) return null;
    const same = old ? content !== null && old.content!.equals(content) : content === null;
    return same ? null : { file, before: old?.content ?? null, content, mode: old?.mode ?? 0o644 };
  }

  afterEdit(file: string) {
    if (!this.active) return;
    const fresh = this.examine(file);
    if (fresh) this.known.set(file, fresh);
  }

  /** Every file of the project that isn't ignored. Null if there are too many. */
  private async look(): Promise<Map<string, Known> | null> {
    const files = await git(this.root, "ls-files", "-co", "--exclude-standard", "-z")
      .then((out) => out.split("\0").filter(Boolean), () => this.walk());
    if (!files || files.length > MAX_FILES) return null;
    const now = new Map<string, Known>();
    let total = 0;
    for (const name of files) {
      const file = path.join(this.root, name);
      const known = this.examine(file, this.known.get(file));
      if (!known) continue;
      now.set(file, known);
      if ((total += known.content?.length ?? 0) > MAX_TOTAL) return null;
    }
    return now;
  }

  private walk(): string[] | null {
    const files: string[] = [];
    const folders = [""];
    for (let dir = folders.pop(); dir !== undefined; dir = folders.pop()) {
      let entries: fs.Dirent[] = [];
      try {
        entries = fs.readdirSync(path.join(this.root, dir), { withFileTypes: true });
      } catch {} // gone, or not ours to read
      for (const e of entries) {
        if (e.isDirectory() && !SKIPPED.has(e.name)) folders.push(path.join(dir, e.name));
        else if (!e.isDirectory()) files.push(path.join(dir, e.name));
      }
      if (files.length > MAX_FILES) return null;
    }
    return files;
  }

  /** Reads a file unless it's the same as before. Null if it isn't there, or shouldn't be kept. */
  private examine(file: string, before?: Known): Known | null {
    if (isSecret(file) || isProtected(this.root, file)) return null;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat || stat.isDirectory()) return null; // git lists submodules, which are folders
    const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    if (before?.stamp === stamp) return before;
    const known: Known = { stamp, mode: stat.mode & 0o777, content: null };
    if (!stat.isFile() || stat.size > MAX_FILE) return known;
    try {
      // A command that's still running could put a link to a private file in its place.
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (fs.fstatSync(fd).ino === stat.ino && fs.realpathSync.native(file) === file) known.content = fs.readFileSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {} // unreadable
    return known;
  }
}

export const hash = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
