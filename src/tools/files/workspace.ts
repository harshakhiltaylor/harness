// The project's files as the tools see them: what the model has read, what it changed, and undo.
import fs from "node:fs";
import path from "node:path";
import { isInside, isSecret, realPath } from "../../safety/paths.ts";
import { REDACTED } from "../../safety/text.ts";
import { Jobs } from "../shell/jobs.ts";
import { showChange, unifiedDiff } from "./diff.ts";
import { type Found, hash, Tracker } from "./tracker.ts";

const MAX_FILE = 10_000_000;

export interface Change {
  turn: number;
  file: string;
  before: Buffer | null; // null: the file didn't exist
  after: string | null; // hash of what was written, or null if the file was deleted
  content?: Buffer | null | undefined; // what was written. Conversations from older versions don't have it.
  /** Set if the file changed while this command ran. That may have been the user, in an editor. */
  by?: string | undefined;
  mode?: number | undefined;
}

/** Where file changes are recorded, so they can be undone later, even after a restart. */
export interface Journal {
  turn: number;
  changes: Change[];
  record(change: Change): void;
  /** Each file the tools changed, as it was before the first time. */
  originals: Map<string, Buffer | null>;
  /** Forgets changes made in this turn and later, once they're undone. keep: their branch still has them. */
  forget(turn: number, keep: boolean): void;
}

/** What the tools remember during a session. */
export class Workspace {
  readonly root: string;
  readonly jobs: Jobs;
  /** Shared with subagents, so /undo covers their edits too. */
  private journal: Journal;
  private seen = new Map<string, string>();
  private tracker: Tracker | null;
  /** What /undo took back, latest last. Gone once something new is changed. */
  private undone: Change[][] = [];

  /** @param track whether to find out what commands change */
  constructor(root: string, journal: Journal, parent?: Workspace, track = true) {
    this.root = root;
    this.jobs = parent?.jobs ?? new Jobs();
    this.journal = parent?.journal ?? journal;
    this.tracker = parent ? parent.tracker : track ? new Tracker(root) : null;
  }

  /** Resolves a path again at the moment of use; it may have changed while the user was deciding. */
  resolve(input: string, write = false): string {
    const real = realPath(this.root, input);
    if (isSecret(real)) throw new Error("this file holds credentials");
    if (write && !isInside(this.root, real)) throw new Error("outside the project folder");
    return real;
  }

  load(file: string): Buffer {
    const stat = fs.statSync(file);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > MAX_FILE) throw new Error("file is larger than 10 MB");
    return fs.readFileSync(file);
  }

  markSeen(file: string, content: Buffer | string) {
    this.seen.set(file, hash(content));
  }

  /** Current content, or null for a new file. Throws unless the model has seen this exact version. */
  currentVersion(file: string): Buffer | null {
    if (!fs.existsSync(file)) return null;
    const content = this.load(file);
    const seen = this.seen.get(file);
    if (!seen) throw new Error("read the file before changing it");
    if (seen !== hash(content)) throw new Error("the file changed since you read it; read it again");
    return content;
  }

  save(file: string, content: string, before: Buffer | null) {
    // The model sees a marker in place of credentials. Saving that marker would destroy the real one.
    if (content.split(REDACTED).length > (before?.toString("utf8") ?? "").split(REDACTED).length) {
      throw new Error("this would overwrite a credential that was hidden from you; edit around it instead");
    }
    const byCommand = this.tracker?.beforeEdit(file, before);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o644);
    try {
      fs.writeFileSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    this.markSeen(file, content);
    this.tracker?.afterEdit(file);
    if (byCommand) this.recordFound(byCommand, "a command");
    this.journal.record({ turn: this.journal.turn, file, before, after: hash(content), content: Buffer.from(content) });
  }

  /** Runs a command and records what it changed. Gives how many changed files can't be brought back. */
  async whileTracking<T>(command: string, run: () => Promise<T>): Promise<{ result: T; missed: number }> {
    const { tracker } = this;
    if (!tracker) return { result: await run(), missed: 0 };
    let missed = 0;
    await tracker.start();
    const finish = async () => {
      const changes = await tracker.finish().catch(() => null);
      missed = changes?.missed ?? 0;
      changes?.found.forEach((found) => this.recordFound(found, command));
    };
    const result = await run().finally(finish);
    return { result, missed };
  }

  private recordFound({ file, before, content, mode }: Found, by: string) {
    this.journal.record({ turn: this.journal.turn, file, before, after: content && hash(content), content, by, mode });
  }

  /** Files that changed while commands ran, among those that undoing from this turn on would restore. */
  changedByCommands(turn = this.journal.changes.at(-1)?.turn ?? 0): string[] {
    return this.names(this.journal.changes.filter((c) => c.turn >= turn && c.by !== undefined));
  }

  /** The same for going to the state after these edits. */
  changedByCommandsUntil(edits: Change[]): string[] {
    const both = new Set(edits.filter((e) => this.journal.changes.includes(e)));
    return this.names([...this.journal.changes, ...edits].filter((c) => c.by !== undefined && !both.has(c)));
  }

  private names = (changes: Change[]) => [...new Set(changes.map((c) => path.relative(this.root, c.file)))];

  /** A change the model wants to make, for the user to check first. Null if it can't be worked out. */
  previewChange(name: string, change: (before: string) => string): string | null {
    try {
      const file = this.resolve(name, true);
      const before = fs.existsSync(file) ? this.load(file).toString("utf8") : "";
      const after = change(before);
      return after === before ? null : showChange(before, after);
    } catch {
      return null; // the edit itself will fail and say why
    }
  }

  /** The model no longer has this file's content, so it must read it again before changing it. */
  unsee(file: string) {
    this.seen.delete(file);
  }

  /** After compaction the model no longer has the file contents, so it must read again. */
  forgetSeen() {
    this.seen.clear();
  }

  /**
   * Reverts changes made in this turn and later. Without a turn, reverts the latest one that changed anything.
   * @param keep the changes still belong to their branch
   * @param commands whether to revert what changed while commands ran
   */
  undo(turn = this.journal.changes.at(-1)?.turn, keep = false, commands = true): string[] {
    if (turn === undefined) return [];
    const report: string[] = [];
    const reverted: Change[] = [];
    const blocked = new Set<string>();
    for (const change of this.journal.changes.filter((c) => c.turn >= turn && (commands || c.by === undefined)).reverse()) {
      const { file, before, after, mode } = change;
      const name = path.relative(this.root, file);
      const now = versionOf(file);
      if (blocked.has(file) || now !== after || realPath(this.root, file) !== file) {
        if (!blocked.has(file)) report.push(`kept ${name}: it changed after the agent's edit`);
        blocked.add(file);
        continue;
      }
      if (before) put(file, before, mode);
      else fs.rmSync(file);
      reverted.unshift(change);
      this.seen.delete(file);
      const line = before ? `restored ${name}` : `removed ${name}`;
      if (!report.includes(line)) report.push(line);
    }
    this.journal.forget(turn, keep);
    if (reverted.length && !keep) this.undone.push(reverted);
    this.latest = this.journal.changes.at(-1);
    return report;
  }

  /** The last change when something was undone. If there's a newer one, redoing would mix old and new. */
  private latest: Change | undefined;

  /** Does again what the last undo took back. */
  redo(): string[] {
    if (this.journal.changes.at(-1) !== this.latest) this.undone = [];
    const changes = this.undone.pop() ?? [];
    const report = new Set<string>();
    const blocked = new Set<string>();
    for (const c of changes) {
      const name = path.relative(this.root, c.file);
      if (blocked.has(c.file) || versionOf(c.file) !== (c.before && hash(c.before)) || c.content === undefined || realPath(this.root, c.file) !== c.file) {
        blocked.add(c.file);
        report.add(`kept ${name}: it changed after /undo`);
        continue;
      }
      if (c.content) put(c.file, c.content, c.mode);
      else fs.rmSync(c.file);
      this.journal.record(c); // under its own request, so that /undo takes back the same again
      this.seen.delete(c.file);
      report.add(c.content ? `changed ${name}` : `removed ${name}`);
    }
    this.latest = this.journal.changes.at(-1);
    return [...report];
  }

  /** Makes the files as they were after these edits, which can be on another branch. Leaves files alone that someone else changed. */
  switchTo(edits: Change[], commands = true): string[] {
    const latest = (list: Change[]) => new Map(list.filter((c) => commands || c.by === undefined).map((c) => [c.file, c]));
    const here = latest(this.journal.changes);
    const there = latest(edits);
    const report: string[] = [];
    for (const file of new Set([...here.keys(), ...there.keys()])) {
      const name = path.relative(this.root, file);
      const original = this.journal.originals.get(file) ?? null;
      const start = original && hash(original);
      const expected = here.has(file) ? here.get(file)!.after : start;
      const wanted = there.has(file) ? there.get(file)!.content : original;
      const now = versionOf(file);
      if (now === (there.has(file) ? there.get(file)!.after : start)) continue;
      if (wanted === undefined) report.push(`kept ${name}: that version wasn't saved`);
      else if (now !== expected || realPath(this.root, file) !== file) report.push(`kept ${name}: it changed after the agent's edit`);
      else if (wanted === null) {
        fs.rmSync(file);
        report.push(`removed ${name}`);
      } else {
        put(file, wanted, there.get(file)?.mode ?? here.get(file)?.mode);
        report.push(`restored ${name}`);
      }
      this.seen.delete(file);
    }
    return report;
  }

  /** What file tools and commands changed in this conversation, as a diff. */
  diff(): string {
    const first = new Map<string, Buffer | null>();
    for (const { file, before } of this.journal.changes) if (!first.has(file)) first.set(file, before);
    return [...first].map(([file, before]) => {
      const name = path.relative(this.root, file);
      const now = fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(file) : "";
      return unifiedDiff(before ?? "", now, [before ? `a/${name}` : "/dev/null", `b/${name}`]);
    }).join("");
  }
}

/** Null if there's nothing. A command may have put a folder in its place. */
function versionOf(file: string): string | null {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? (stat.isFile() ? hash(fs.readFileSync(file)) : "not a file") : null;
}

/** Writes a file back. The mode only matters if it's gone. */
function put(file: string, content: Buffer, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}
