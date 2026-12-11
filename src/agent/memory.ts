// Short notes about a project that carry over to later conversations. Notes without a topic are always loaded.
// Those under a topic are only listed by name, and the model opens them when it needs them.
import fs from "node:fs";
import path from "node:path";
import { projectSlug, STATE_DIR } from "../config/settings.ts";
import { planted, redact } from "../safety/text.ts";

const MAX_NOTES = 100;
const MAX_TOPICS = 50;
const MAX_LENGTH = 2000;
export const TOPIC = /^[a-z0-9][a-z0-9-]{0,40}$/;
/** The most characters of notes that every conversation gets, unless settings say otherwise. Notes under a topic don't count. */
export const MEMORY_LIMIT = 4000;

export class Memory {
  readonly file: string;
  private folder: string;

  readonly limit: number;

  constructor(root: string, stateDir = STATE_DIR, limit = MEMORY_LIMIT) {
    this.limit = limit;
    this.file = path.join(stateDir, "memory", `${projectSlug(root)}.md`);
    this.folder = this.file.slice(0, -3);
  }

  private at(topic?: string): string {
    if (topic === undefined) return this.file;
    if (!TOPIC.test(topic)) throw new Error("topics use small letters, digits and dashes");
    return path.join(this.folder, `${topic}.md`);
  }

  notes(topic?: string): string[] {
    const file = this.at(topic);
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, "utf8").split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2));
  }

  topics(): { name: string; notes: number }[] {
    if (!fs.existsSync(this.folder)) return [];
    const names = fs.readdirSync(this.folder).filter((f) => f.endsWith(".md") && TOPIC.test(f.slice(0, -3))).map((f) => f.slice(0, -3));
    return names.sort().map((name) => ({ name, notes: this.notes(name).length }));
  }

  add(note: string, topic?: string) {
    const notes = this.notes(topic);
    const clean = this.clean(note);
    if (!clean || notes.includes(clean)) return;
    if (notes.length >= MAX_NOTES) throw new Error(`there are already ${MAX_NOTES} notes; remove some first`);
    if (topic !== undefined && !notes.length && this.topics().length >= MAX_TOPICS) throw new Error(`there are already ${MAX_TOPICS} topics; use one of those`);
    this.save(this.fitting(notes, [...notes, clean], topic), topic);
  }

  /** Puts another note in place of note number `n`, such as a shorter one. Returns the old one. */
  replace(n: number, note: string, topic?: string): string {
    const notes = this.notes(topic);
    const old = notes[n - 1];
    if (n < 1 || old === undefined) throw new Error(`there is no note ${n}`);
    const clean = this.clean(note);
    if (!clean) throw new Error("the new note is empty; to remove the note, use remove");
    this.save(this.fitting(notes, notes.with(n - 1, clean), topic), topic);
    return old;
  }

  private clean(note: string): string {
    const why = planted(note);
    if (why) throw new Error(`not saved, because ${why}. Notes are read in every later conversation`);
    const clean = redact(note).replace(/\s+/g, " ").trim();
    if (clean.length > MAX_LENGTH) throw new Error(`keep a note under ${MAX_LENGTH} characters`);
    return clean;
  }

  /**
   * Every conversation gets the notes without a topic, so they have a limit. When they're full, the model has to make room
   * itself: it knows best what still matters. A change that makes them smaller is always fine.
   */
  private fitting(before: string[], after: string[], topic?: string): string[] {
    const size = (notes: string[]) => notes.reduce((n, note) => n + note.length, 0);
    if (topic !== undefined || size(after) <= this.limit || size(after) <= size(before)) return after;
    throw new Error(
      `the notes that every conversation gets would be ${size(after)} characters, over the limit of ${this.limit}. ` +
      `Make room first: shorten or merge notes with replace, remove ones that no longer matter, or keep this under a topic. The notes now:\n` +
      before.map((n, i) => `${i + 1}. ${n}`).join("\n"),
    );
  }

  /** Removes note number `n`, counting from 1. */
  remove(n: number, topic?: string): string {
    const notes = this.notes(topic);
    const [gone] = notes.splice(n - 1, 1);
    if (n < 1 || gone === undefined) throw new Error(`there is no note ${n}`);
    if (notes.length || topic === undefined) this.save(notes, topic);
    else fs.rmSync(this.at(topic));
    return gone;
  }

  private save(notes: string[], topic?: string) {
    const file = this.at(topic);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, notes.map((n) => `- ${n}\n`).join(""), { mode: 0o600 });
  }
}
