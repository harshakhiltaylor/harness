// What a look back over a conversation suggested keeping: notes and skills. They wait here until the user decides,
// because both reach every later conversation.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { projectSlug, STATE_DIR } from "../config/settings.ts";
import { planted, redact } from "../safety/text.ts";

const Suggestion = z.union([
  z.strictObject({ kind: z.literal("note"), text: z.string() }),
  z.strictObject({ kind: z.literal("skill"), name: z.string(), description: z.string(), body: z.string() }),
]);
export type Suggestion = z.infer<typeof Suggestion>;

const MAX_WAITING = 30;
const MAX_NOTES = 5;
const MAX_SKILLS = 2;

/** What the model suggested, read from its reply. A model that doesn't write JSON can still list notes, one per line. */
export function readSuggestions(reply: string): Suggestion[] {
  const found: Suggestion[] = [];
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  let given: { notes?: unknown; skills?: unknown } | null = null;
  try {
    if (start >= 0 && end > start) given = JSON.parse(reply.slice(start, end + 1));
  } catch {} // read as a list below
  if (given && typeof given === "object") {
    for (const note of Array.isArray(given.notes) ? given.notes : []) if (typeof note === "string") found.push({ kind: "note", text: note });
    for (const s of Array.isArray(given.skills) ? given.skills : []) {
      const skill = Suggestion.safeParse({ kind: "skill", ...s });
      if (skill.success) found.push(skill.data);
    }
  } else {
    for (const line of reply.split("\n")) {
      const note = /^\s*[-*] (.+)$/.exec(line)?.[1]?.trim();
      if (note) found.push({ kind: "note", text: note });
    }
  }
  const clean = found.flatMap((s): Suggestion[] => {
    if (s.kind === "note") {
      const text = redact(s.text).replace(/\s+/g, " ").trim();
      return text && text.length < 500 && !planted(text) ? [{ kind: "note", text }] : [];
    }
    const ok = /^[a-z0-9][a-z0-9-]{0,63}$/.test(s.name) && s.description.trim() && s.body.trim() && !planted(s.description) && !planted(s.body);
    return ok ? [{ ...s, body: redact(s.body) }] : [];
  });
  return [...clean.filter((s) => s.kind === "note").slice(0, MAX_NOTES), ...clean.filter((s) => s.kind === "skill").slice(0, MAX_SKILLS)];
}

/** How a suggestion is shown to the user. */
export const describeSuggestion = (s: Suggestion) => (s.kind === "note" ? `Note: ${s.text}` : `Skill /${s.name}: ${s.description}\n${s.body}`);

export class Pending {
  readonly file: string;

  constructor(root: string, stateDir = STATE_DIR) {
    this.file = path.join(stateDir, "pending", `${projectSlug(root)}.json`);
  }

  list(): Suggestion[] {
    try {
      return z.array(Suggestion).parse(JSON.parse(fs.readFileSync(this.file, "utf8")));
    } catch {
      return [];
    }
  }

  /** Adds what isn't waiting already. The oldest go when there are too many. Returns how many were added. */
  add(items: Suggestion[]): number {
    const waiting = this.list();
    const known = new Set(waiting.map((s) => (s.kind === "note" ? s.text : `/${s.name}`)));
    const fresh = items.filter((s) => !known.has(s.kind === "note" ? s.text : `/${s.name}`));
    this.save([...waiting, ...fresh].slice(-MAX_WAITING));
    return fresh.length;
  }

  save(items: Suggestion[]) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, JSON.stringify(items, null, 2), { mode: 0o600 });
  }
}
