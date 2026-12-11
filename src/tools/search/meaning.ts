// Finds code by what it's about. Words are compared the way search engines do it, with names such as parseUserInput
// taken apart. If the settings name an embedding model on this computer, passages that mean something similar are found too.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { projectSlug } from "../../config/settings.ts";
import { redact } from "../../safety/text.ts";
import { type Tool, tool } from "../tool.ts";
import { Texts } from "./texts.ts";

const LINES = 40;
const OVERLAP = 8;
const MAX_PASSAGES = 8000;
const BATCH = 32;

interface Passage {
  file: string;
  from: number;
  text: string;
  words: Map<string, number>;
  length: number;
}
export type Embed = (texts: string[], asQuery: boolean, signal: AbortSignal) => Promise<number[][]>;

/** "parseUserInputs" becomes parse, user, input and parseuserinput, so that "sqlite" finds SQLite as well. */
export function words(text: string): string[] {
  return text.split(/[^\p{L}\p{N}]+/u).flatMap((name) => {
    const parts = name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").split(" ");
    return parts.length > 1 ? [...parts, name] : parts;
  }).map((w) => w.toLowerCase()).filter((w) => w.length > 1 && w.length < 40).map((w) => (w.length > 3 ? w.replace(/(?<!s)s$/, "") : w));
}

/** A piece of text, ready to be compared. The name it goes by counts double. */
export function passage(name: string, from: number, text: string): Passage {
  const about = words(name);
  const all = [...words(text), ...about, ...about];
  const counts = new Map<string, number>();
  for (const w of all) counts.set(w, (counts.get(w) ?? 0) + 1);
  return { file: name, from, text, words: counts, length: all.length };
}

function passages(file: string, text: string): Passage[] {
  const lines = text.split("\n");
  if (lines.some((l) => l.length > 5000)) return []; // generated
  const found: Passage[] = [];
  for (let from = 0; from === 0 || from + OVERLAP < lines.length; from += LINES - OVERLAP) {
    const part = lines.slice(from, from + LINES).join("\n");
    if (part.trim()) found.push(passage(file, from + 1, part));
  }
  return found;
}

/** Positions of the passages that fit the query, best first. */
export function byWords(all: Passage[], query: string): number[] {
  const wanted = [...new Set(words(query))];
  const average = all.reduce((sum, p) => sum + p.length, 0) / (all.length || 1);
  const rarity = new Map(wanted.map((w) => {
    const n = all.filter((p) => p.words.has(w)).length;
    return [w, Math.log(1 + (all.length - n + 0.5) / (n + 0.5))];
  }));
  const score = (p: Passage) => wanted.reduce((sum, w) => {
    const n = p.words.get(w) ?? 0;
    return sum + (rarity.get(w)! * n * 2.2) / (n + 1.2 * (0.25 + (0.75 * p.length) / average));
  }, 0);
  return all.map((p, i) => ({ i, score: score(p) })).filter((s) => s.score > 0).sort((a, b) => b.score - a.score).map((s) => s.i);
}

const similarity = (a: Float32Array, b: Float32Array) => {
  let [dot, x, y] = [0, 0, 0];
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    x += a[i]! ** 2;
    y += b[i]! ** 2;
  }
  return dot / (Math.sqrt(x * y) || 1);
};

export class CodeSearch {
  private texts: Texts<Passage[]>;
  private file: string;
  private model: string;
  private embed: Embed | null;
  private vectors: Map<string, Float32Array> | null = null;

  /** @param model names the embedding model, since vectors of different ones can't be compared */
  constructor(root: string, stateDir: string, model = "", embed: Embed | null = null) {
    this.texts = new Texts(root, passages);
    this.file = path.join(stateDir, "index", `${projectSlug(root)}.json`);
    this.model = model;
    this.embed = embed;
  }

  async find(query: string, mayRead: (name: string) => boolean, signal: AbortSignal, say: (text: string) => void, count = 8): Promise<string> {
    const all = [...(await this.texts.load(mayRead, () => true)).values()].flat();
    const lists = [byWords(all, query).slice(0, 100)];
    if (this.embed && all.length <= MAX_PASSAGES) {
      // Without the model, words still work.
      const near = await this.byMeaning(all, query, signal, say).catch((err: Error) => {
        if (signal.aborted) throw err;
        say(`Searching by words only: ${err.message}`);
        return [];
      });
      lists.push(near.slice(0, 100));
    }
    // Being near the top of either list counts; being in both counts more.
    const scores = new Map<number, number>();
    for (const list of lists) list.forEach((i, n) => scores.set(i, (scores.get(i) ?? 0) + 1 / (60 + n)));
    const best: Passage[] = [];
    for (const [i] of [...scores].sort((a, b) => b[1] - a[1])) {
      const p = all[i]!;
      if (best.some((b) => b.file === p.file && Math.abs(b.from - p.from) < LINES)) continue; // the passage next to it
      if (best.push(p) === count) break;
    }
    const wanted = new Set(words(query));
    return best.map((p) => `${p.file}:${p.from}\n${excerpt(p, wanted)}`).join("\n\n") || "Nothing fits. Try other words, or Grep.";
  }

  private async byMeaning(all: Passage[], query: string, signal: AbortSignal, say: (text: string) => void): Promise<number[]> {
    const vectors = (this.vectors ??= this.load());
    const keys = all.map((p) => createHash("sha256").update(`${p.file}\n${p.text}`).digest("base64url").slice(0, 22));
    const missing = [...new Map(keys.map((k, i) => [k, i])).entries()].filter(([k]) => !vectors.has(k));
    if (missing.length > BATCH * 4) say(`Indexing ${missing.length} passages for search. Only the first time takes long.`);
    try {
      for (let i = 0; i < missing.length; i += BATCH) {
        const part = missing.slice(i, i + BATCH);
        const made = await this.embed!(part.map(([, n]) => redact(`${all[n]!.file}\n${all[n]!.text}`)), false, signal);
        if (made.length !== part.length) throw new Error("the embedding model gave too few answers");
        part.forEach(([k], n) => vectors.set(k, Float32Array.from(made[n]!)));
      }
    } finally {
      if (missing.length) this.save(new Set(keys));
    }
    const [about] = await this.embed!([redact(query)], true, signal);
    const wanted = Float32Array.from(about ?? []);
    return all.map((_, i) => ({ i, score: similarity(wanted, vectors.get(keys[i]!)!) })).filter((s) => s.score > 0).sort((a, b) => b.score - a.score).map((s) => s.i);
  }

  private load(): Map<string, Float32Array> {
    try {
      const { model, vectors } = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (model !== this.model) return new Map();
      return new Map(Object.entries(vectors as Record<string, string>).map(([k, v]) => [k, new Float32Array(new Uint8Array(Buffer.from(v, "base64")).buffer)]));
    } catch {
      return new Map(); // none yet
    }
  }

  /** Keeps only what the project still has. */
  private save(keys: Set<string>) {
    const vectors = Object.fromEntries([...this.vectors!].filter(([k]) => keys.has(k)).map(([k, v]) => [k, Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("base64")]));
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${this.file}.new`, JSON.stringify({ model: this.model, vectors }), { mode: 0o600 });
    fs.renameSync(`${this.file}.new`, this.file);
  }
}

/** The part of a passage that fits best, with line numbers. */
function excerpt(p: Passage, wanted: Set<string>): string {
  const lines = p.text.split("\n");
  const hits = lines.map((l) => words(l).filter((w) => wanted.has(w)).length);
  const size = 12;
  let best = 0;
  let most = -1;
  for (let i = 0; i <= Math.max(0, lines.length - size); i++) {
    const n = hits.slice(i, i + size).reduce((a, b) => a + b, 0);
    if (n > most) [best, most] = [i, n];
  }
  return lines.slice(best, best + size).map((l, i) => `  ${p.from + best + i}: ${l.slice(0, 200)}`).join("\n");
}

export const codeSearchTool = (search: CodeSearch, mayRead: (name: string) => boolean, say: (text: string) => void): Tool => tool({
  name: "CodeSearch",
  description:
    "Find code and documentation by topic when you don't know the exact names, such as \"where are failed logins counted\". " +
    "Returns the passages that fit best, with file and line. Use Grep for exact text.",
  schema: z.strictObject({ query: z.string().min(2).max(500) }),
  action: () => ({ kind: "read", path: "." }),
  preview: (i) => i.query,
  run: (i, _ws, signal) => search.find(i.query, mayRead, signal, say),
});
