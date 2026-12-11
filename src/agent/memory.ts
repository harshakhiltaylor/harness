// Short notes about a project that carry over to later conversations. Notes without a topic are always loaded.
// Those under a topic are only listed by name, and the model opens them when it needs them.
import fs from "node:fs";
import path from "node:path";
import { projectSlug, STATE_DIR } from "../config/settings.ts";
import { redact } from "../safety/text.ts";

const MAX_NOTES = 100;
const MAX_TOPICS = 50;
const MAX_LENGTH = 2000;
export const TOPIC = /^[a-z0-9][a-z0-9-]{0,40}$/;

export class Memory {
  readonly file: string;
  private folder: string;

  constructor(root: string, stateDir = STATE_DIR) {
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
    const clean = redact(note).replace(/\s+/g, " ").trim();
    if (!clean || notes.includes(clean)) return;
    if (clean.length > MAX_LENGTH) throw new Error(`keep a note under ${MAX_LENGTH} characters`);
    if (notes.length >= MAX_NOTES) throw new Error(`there are already ${MAX_NOTES} notes; remove some first`);
    if (topic !== undefined && !notes.length && this.topics().length >= MAX_TOPICS) throw new Error(`there are already ${MAX_TOPICS} topics; use one of those`);
    this.save([...notes, clean], topic);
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
