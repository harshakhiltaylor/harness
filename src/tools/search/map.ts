// An overview of the code that fits in a small context: the definitions most of the project depends on, with their signatures.
// Files that use each other's names form a graph, and a file counts for more if files that count use it.
import path from "node:path";
import { z } from "zod";
import { type Tool, tool } from "../tool.ts";
import { Texts } from "./texts.ts";

const JS = [
  /^(?:export )?(?:default )?(?:declare )?(?:abstract )?(?:async )?(?:function\*?|class|interface|type|enum|namespace) ([\w$]+)(?=[ <({=]|$)/,
  /^(?:export )(?:const|let|var) ([\w$]+)/,
];
const JS_METHOD = /^(?:(?:public|private|protected|static|async|override|get|set) )*([\w$]+) ?\([^;]*\)(?: ?:[^{;=]+)? ?\{$/;
const C = [/^(?:typedef )?(?:struct|class|enum|union|namespace) (\w+)(?!.*;$)/, /^#define (\w+)/, /^(?!return|else|if|for|while|switch)[A-Za-z_][\w:<>,*& ]* [*&]*([\w:~]+) ?\([^;]*$/];
const JVM = [
  /^(?:@\w+ )*(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|data|partial|readonly) )*(?:class|interface|enum|record|struct|object|trait|@interface) (\w+)/,
  /^(?:@\w+ )*(?:(?:public|protected|internal|static|final|abstract|override|async|virtual|suspend|open) )+[\w<>[\],.?]+(?: [\w<>[\],.?]+)* (\w+) ?\(/,
  /^(?:(?:public|private|protected|internal|override|open|suspend|inline|static|mutating) )*(?:fun|func|def) (?:<[^>]*> )?(?:\w+\.)?(\w+)/,
];
/** What defines a name, on a line without its indentation. */
const DEFINITIONS: Record<string, RegExp[]> = {
  ...Object.fromEntries(["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "vue", "svelte"].map((e) => [e, JS])),
  ...Object.fromEntries(["c", "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm"].map((e) => [e, C])),
  ...Object.fromEntries(["java", "kt", "kts", "cs", "scala", "swift", "groovy", "dart"].map((e) => [e, JVM])),
  py: [/^(?:async )?(?:def|class) (\w+)/],
  go: [/^func (?:\([^)]*\) ?)?(\w+)/, /^type (\w+)/],
  rs: [/^(?:pub(?:\([^)]*\))? )?(?:(?:async|unsafe|const|extern) )*(?:fn|struct|enum|trait|type|mod|union) (\w+)/, /^macro_rules! (\w+)/],
  rb: [/^(?:def (?:self\.)?|class |module )([\w?!]+)/],
  php: [/^(?:(?:abstract|final|public|private|protected|static) )*(?:function|class|interface|trait|enum) (\w+)/],
  ex: [/^(?:defmodule|defp?|defmacro|defprotocol) ([\w.?!]+)/],
  exs: [/^(?:defmodule|defp?) ([\w.?!]+)/],
  lua: [/^(?:local )?function ([\w.:]+)/],
  sh: [/^(?:function )?([\w-]+) ?\(\) ?\{/],
  zig: [/^(?:pub )?(?:fn|const) (\w+)/],
};
const NOT_METHODS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "do", "else", "constructor"]);

interface Definition {
  name: string;
  line: number;
  text: string;
  /** A method. Its name may be a common word, so a use of the word says less. */
  inner: boolean;
}
interface Source {
  definitions: Definition[];
  /** How often each name is used. */
  names: Map<string, number>;
}

const kind = (name: string) => path.extname(name).slice(1).toLowerCase();

/** Whether a file is source code, as opposed to text or data. */
export const isCode = (name: string) => kind(name) in DEFINITIONS;

export function readSource(name: string, text: string): Source {
  const patterns = DEFINITIONS[kind(name)] ?? [];
  const definitions: Definition[] = [];
  const names = new Map<string, number>();
  text.split("\n").forEach((raw, i) => {
    if (raw.length > 1000) return; // generated
    for (const [word] of raw.matchAll(/[A-Za-z_$][\w$]{2,}/g)) names.set(word, (names.get(word) ?? 0) + 1);
    const line = raw.trim().replace(/\s+/g, " ").slice(0, 300);
    let found = patterns.map((p) => p.exec(line)?.[1]).find(Boolean);
    const inner = /^\s/.test(raw);
    if (!found && patterns === JS && /^(\t| {2}| {4})\S/.test(raw)) found = JS_METHOD.exec(line)?.[1];
    if (found && !NOT_METHODS.has(found)) definitions.push({ name: found, line: i + 1, text: line.replace(/ ?\{$/, "").slice(0, 160), inner });
  });
  return { definitions, names };
}

/** The names and paths a focus asks for. */
const matches = (focus: string[], text: string) => focus.some((f) => text.toLowerCase().includes(f));

/** Ranks files and definitions. Those that fit the focus, and what they use, come first. */
export function drawMap(sources: Map<string, Source>, focus: string, max: number): string {
  const wanted = focus.toLowerCase().split(/[^\w$./-]+/).filter((w) => w.length > 2);
  const files = [...sources.keys()];
  const definedIn = new Map<string, number[]>();
  files.forEach((f, i) => {
    for (const name of new Set(sources.get(f)!.definitions.filter((d) => !d.inner).map((d) => d.name))) definedIn.set(name, [...(definedIn.get(name) ?? []), i]);
  });
  // Who uses whom. A name defined in many places says little about any of them.
  const uses: Map<number, number>[] = files.map(() => new Map());
  const importance = new Map<string, number>();
  files.forEach((f, from) => {
    for (const [name, times] of sources.get(f)!.names) {
      const places = definedIn.get(name);
      if (!places || places.length > 5) continue;
      for (const to of places) if (to !== from) uses[from]!.set(to, (uses[from]!.get(to) ?? 0) + Math.sqrt(times) / places.length);
    }
  });
  const fits = files.map((f) => (wanted.length && (matches(wanted, f) || sources.get(f)!.definitions.some((d) => matches(wanted, d.name))) ? 50 : 1));
  const total = fits.reduce((a, b) => a + b, 0);
  const start = fits.map((n) => n / total);
  let rank = start;
  for (let round = 0; round < 20; round++) {
    const next = start.map((s) => s * 0.15);
    uses.forEach((targets, from) => {
      const sum = [...targets.values()].reduce((a, b) => a + b, 0);
      if (!sum) start.forEach((s, i) => (next[i]! += 0.85 * rank[from]! * s));
      else for (const [to, weight] of targets) next[to]! += (0.85 * rank[from]! * weight) / sum;
    });
    rank = next;
  }
  files.forEach((f, from) => {
    for (const [name, times] of sources.get(f)!.names) {
      for (const to of definedIn.get(name) ?? []) if (to !== from) importance.set(`${to}:${name}`, (importance.get(`${to}:${name}`) ?? 0) + rank[from]! * Math.sqrt(times));
    }
  });

  const order = files.map((_, i) => i).filter((i) => sources.get(files[i]!)!.definitions.length).sort((a, b) => rank[b]! - rank[a]!);
  const out: string[] = [];
  let size = 0;
  for (const [n, i] of order.entries()) {
    const score = (d: Definition) => (importance.get(`${i}:${d.name}`) ?? 0) + (matches(wanted, d.name) ? 1 : 0) + (d.inner ? 0 : 1e-6);
    const all = sources.get(files[i]!)!.definitions;
    const best = [...all].sort((a, b) => score(b) - score(a)).slice(0, n < 10 ? 12 : 5).sort((a, b) => a.line - b.line);
    const part = [files[i]!, ...best.map((d) => `  ${d.line}: ${d.text}`), ...(best.length < all.length ? [`  (${all.length - best.length} more)`] : [])].join("\n");
    if (size + part.length > max) {
      out.push(`[${order.length - n} more files with definitions]`);
      break;
    }
    size += part.length + 1;
    out.push(part);
  }
  return out.join("\n");
}

export class CodeMap {
  private texts: Texts<Source>;
  constructor(root: string) {
    this.texts = new Texts(root, readSource);
  }

  async draw(focus: string, mayRead: (name: string) => boolean, max = 10_000): Promise<string> {
    return drawMap(await this.texts.load(mayRead, (name) => Object.hasOwn(DEFINITIONS, kind(name))), focus, max) || "No code in a language the map knows. Use Glob and Grep.";
  }
}

export const mapTool = (map: CodeMap, mayRead: (name: string) => boolean): Tool => tool({
  name: "CodeMap",
  description:
    "Get an overview of the code: the most used files with their main definitions, line numbers and signatures. " +
    "Call it first when you don't know the project. With a focus, it shows what matters for that.",
  schema: z.strictObject({ focus: z.string().max(500).optional().describe("Names, paths or words from the task") }),
  action: () => ({ kind: "read", path: "." }),
  preview: (i) => i.focus ?? "the project",
  run: (i) => map.draw(i.focus ?? "", mayRead),
});
