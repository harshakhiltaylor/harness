// Notices comments such as "// make this async AI!" that you save in your editor, and turns them into requests.
import fs from "node:fs";
import path from "node:path";
import { git } from "../agent/worktree.ts";
import { realPath } from "../safety/paths.ts";
import { clip, redact } from "../safety/text.ts";

const QUIET_MS = 400;
const MAX_FILE = 300_000;
/** More at once is a checkout or a formatter, not someone typing. Comments that arrive that way may be anybody's. */
const MAX_AT_ONCE = 3;

export interface Comment {
  file: string;
  line: number;
  text: string;
  /** Asks for an answer rather than a change. */
  question: boolean;
}

/** Comments that begin or end with AI! or AI?. */
export function findComments(file: string, text: string): Comment[] {
  return text.split("\n").flatMap((line, i) => {
    if (line.length > 1000 || !line.includes("AI")) return [];
    const comment = /(?:\/\/+|#+|--+|;+|\/\*+|<!--|%+|^\s*\*)\s*(.*)$/.exec(line)?.[1]?.replace(/\s*(?:\*\/|-->)\s*$/, "").trim();
    const mark = comment && (/(?:^|\s)AI([!?])$/.exec(comment) ?? /^AI([!?])(?=\s|$)/.exec(comment));
    return mark ? [{ file, line: i + 1, text: comment.replace(/^AI[!?]\s*|\s*AI[!?]$/g, "").trim(), question: mark[1] === "?" }] : [];
  });
}

export function watchRequest(comments: Comment[]): string {
  const list = comments.map((c) => `- ${c.file}:${c.line}: ${c.text || "(see the code around it)"}`).join("\n");
  return comments.every((c) => c.question)
    ? `I left questions for you in comments:\n${list}\n\nRead the code around them and answer here. Don't change any files.`
    : `I left instructions for you in comments:\n${list}\n\nRead the code around them and do what they say. Answer questions here. Then remove these comments, and leave all others.`;
}

export class Watcher {
  private root: string;
  private mayRead: (name: string) => boolean;
  private found: (comments: Comment[]) => void;
  private watcher: fs.FSWatcher;
  private changed = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  /** Comments passed on already, for as long as they're there. */
  private handled = new Map<string, Set<string>>();
  private paused = false;

  constructor(root: string, mayRead: (name: string) => boolean, found: (comments: Comment[]) => void) {
    this.root = root;
    this.mayRead = mayRead;
    this.found = found;
    this.watcher = fs.watch(root, { recursive: true }, (_event, name) => {
      if (this.paused || !name || name.split(path.sep).some((part) => part.startsWith(".") || part === "node_modules")) return;
      this.changed.add(name);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.look(), QUIET_MS);
    });
    this.watcher.on("error", () => this.close());
  }

  /** While the agent works, changes are its own. */
  pause() {
    this.paused = true;
    clearTimeout(this.timer);
    this.changed.clear();
  }

  resume() {
    // The system reports changes a little late.
    setTimeout(() => (this.paused = false), QUIET_MS).unref();
  }

  close() {
    clearTimeout(this.timer);
    this.watcher.close();
  }

  private async look() {
    const names = [...this.changed];
    this.changed.clear();
    const files: string[] = [];
    for (const name of names.slice(0, 50)) {
      if (fs.lstatSync(path.join(this.root, name), { throwIfNoEntry: false })?.isFile() && !(await this.ignored(name))) files.push(name);
    }
    if (this.paused || names.length > 50 || files.length > MAX_AT_ONCE) return;
    const fresh = files.flatMap((name) => {
      const comments = this.read(name);
      const before = this.handled.get(name);
      this.handled.set(name, new Set(comments.map((c) => c.text)));
      return comments.filter((c) => !before?.has(c.text));
    });
    if (fresh.length) this.found(fresh);
  }

  private read(name: string): Comment[] {
    try {
      const file = path.join(this.root, name);
      if (!this.mayRead(name) || realPath(this.root, name) !== file || fs.statSync(file).size > MAX_FILE) return [];
      return findComments(name, fs.readFileSync(file, "utf8")).slice(0, 10).map((c) => ({ ...c, text: redact(clip(c.text, 500)) }));
    } catch {
      return []; // gone again
    }
  }

  private ignored = (name: string) => git(this.root, "check-ignore", "-q", "--", name).then(() => true, () => false);
}
