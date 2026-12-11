// The text of the project's files, read again only when a file changes. Used to map the code and to search it.
import fs from "node:fs";
import path from "node:path";
import { isSecret, realPath } from "../../safety/paths.ts";
import { projectFiles } from "../files/project.ts";

const MAX_FILES = 20_000;
const MAX_FILE = 300_000;
const MAX_TOTAL = 50_000_000;

interface Entry<T> {
  stamp: string;
  value: T;
}

/** Keeps what `prepare` made of each file. */
export class Texts<T> {
  private root: string;
  private prepare: (name: string, text: string) => T;
  private known = new Map<string, Entry<T>>();

  constructor(root: string, prepare: (name: string, text: string) => T) {
    this.root = root;
    this.prepare = prepare;
  }

  /** @param mayRead asked for each file, so that rules against reading one also keep it out of here */
  async load(mayRead: (name: string) => boolean, wanted: (name: string) => boolean): Promise<Map<string, T>> {
    const names = await projectFiles(this.root, MAX_FILES);
    if (!names) throw new Error(`the project has more than ${MAX_FILES} files; use Glob and Grep`);
    const now = new Map<string, Entry<T>>();
    let total = 0;
    for (const name of names) {
      if (!wanted(name) || !mayRead(name)) continue;
      const file = path.join(this.root, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > MAX_FILE || (total += stat.size) > MAX_TOTAL) continue;
      const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      const before = this.known.get(name);
      if (before?.stamp === stamp) {
        now.set(name, before);
        continue;
      }
      try {
        if (realPath(this.root, name) !== file || isSecret(file)) continue; // in a linked folder, or private
        const text = fs.readFileSync(file);
        if (!text.subarray(0, 8000).includes(0)) now.set(name, { stamp, value: this.prepare(name, text.toString("utf8")) });
      } catch {} // gone or unreadable
    }
    this.known = now;
    return new Map([...now].map(([name, { value }]) => [name, value]));
  }
}
