// Skills the agent wrote itself, from what worked. They live with the user's own skills in ~/.harness/skills, marked
// "made-by: harness". The agent may change only those, and the ones nobody uses are put away after a while.
// Deleting that line makes a skill the user's own.
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "../config/settings.ts";
import { planted, redact } from "../safety/text.ts";
import { listDir, parseSkill, type Skill } from "./skills.ts";

export const MADE_BY_AGENT = "harness";
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_DESCRIPTION = 400;
/** Skills are read whole, so a long one crowds out the work. */
const MAX_BODY = 24_000;
const DAY = 86_400_000;

/** When each skill was made and last used, in milliseconds. */
type Usage = Record<string, { made: number; used: number }>;

export class OwnSkills {
  readonly dir: string;

  constructor(stateDir = STATE_DIR) {
    this.dir = path.join(stateDir, "skills");
  }

  private file = (name: string) => path.join(this.dir, name, "SKILL.md");
  private get usageFile() {
    return path.join(this.dir, ".usage.json");
  }
  private get archiveDir() {
    return path.join(this.dir, ".archive");
  }

  /** Whether the agent made this skill, and nobody has taken it over since. */
  madeByAgent(name: string): boolean {
    if (!NAME.test(name)) return false;
    try {
      return parseSkill(fs.readFileSync(this.file(name), "utf8")).fields["made-by"] === MADE_BY_AGENT;
    } catch {
      return false;
    }
  }

  /** The text of a skill the agent made. */
  read(name: string): { description: string; body: string } {
    this.own(name);
    const { fields, body } = parseSkill(fs.readFileSync(this.file(name), "utf8"));
    return { description: fields.description ?? "", body: body.trim() };
  }

  create(name: string, description: string, body: string): Skill {
    if (!NAME.test(name)) throw new Error("skill names use small letters, digits and dashes");
    if (fs.existsSync(path.join(this.dir, name))) {
      throw new Error(`there is a skill named ${name} already; ${this.madeByAgent(name) ? "change it with patch" : "it's the user's, so choose another name"}`);
    }
    return this.save(name, description, body);
  }

  /** Replaces text that occurs once in a skill the agent made. */
  patch(name: string, old: string, replacement: string): Skill {
    const { description, body } = this.read(name);
    const times = old ? body.split(old).length - 1 : 0;
    if (times !== 1) throw new Error(times ? `that text is in the skill ${times} times; give more of it` : "that text isn't in the skill; read it with Skill first");
    return this.save(name, description, body.replace(old, () => replacement));
  }

  /** Moves a skill the agent made out of the way. Nothing is deleted. */
  archive(name: string) {
    this.own(name);
    fs.mkdirSync(this.archiveDir, { recursive: true, mode: 0o700 });
    fs.renameSync(path.join(this.dir, name), path.join(this.archiveDir, `${name}-${Date.now()}`));
    const usage = this.usage();
    delete usage[name];
    this.saveUsage(usage);
  }

  /** The names of skills that were put away. */
  archived(): string[] {
    return [...new Set(listDir(this.archiveDir).flatMap((f) => /^(.+)-\d+$/.exec(f)?.[1] ?? []))];
  }

  /** Brings back the latest skill of that name that was put away. */
  restore(name: string): Skill {
    const latest = listDir(this.archiveDir).filter((f) => f.slice(0, f.lastIndexOf("-")) === name && /-\d+$/.test(f)).sort().at(-1);
    if (!latest) throw new Error(`no skill named ${name} was put away`);
    if (fs.existsSync(path.join(this.dir, name))) throw new Error(`there is a skill named ${name} already`);
    fs.renameSync(path.join(this.archiveDir, latest), path.join(this.dir, name));
    this.used(name);
    const { description, body } = this.read(name);
    return this.skill(name, description, body);
  }

  /** Notes that a skill was used, so it isn't put away. */
  used(name: string) {
    if (!this.madeByAgent(name)) return;
    const usage = this.usage();
    usage[name] = { made: usage[name]?.made ?? Date.now(), used: Date.now() };
    this.saveUsage(usage);
  }

  /** Puts away the skills the agent made that weren't used for this many days. Returns their names. */
  tidy(days: number, now = Date.now()): string[] {
    if (days <= 0) return [];
    const usage = this.usage();
    return listDir(this.dir).filter((name) => {
      if (!this.madeByAgent(name)) return false;
      const last = usage[name]?.used ?? fs.statSync(this.file(name)).mtimeMs;
      if (now - last < days * DAY) return false;
      this.archive(name);
      return true;
    });
  }

  private own(name: string) {
    if (!this.madeByAgent(name)) throw new Error(`there is no skill named ${name} that you made; you can change only those`);
  }

  private save(name: string, description: string, body: string): Skill {
    const about = description.replace(/\s+/g, " ").trim();
    const text = redact(body.trim());
    if (!about) throw new Error("a skill needs a description that says what it's for and when to use it");
    if (about.length > MAX_DESCRIPTION) throw new Error(`keep the description under ${MAX_DESCRIPTION} characters`);
    if (!text) throw new Error("the skill has no instructions");
    if (text.length > MAX_BODY) throw new Error(`keep a skill under ${MAX_BODY} characters: it's read whole. Leave out what isn't needed every time`);
    for (const part of [about, text]) {
      const why = planted(part);
      if (why) throw new Error(`not saved, because ${why}. Skills are read in later conversations`);
    }
    fs.mkdirSync(path.join(this.dir, name), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file(name), `---\nname: ${name}\ndescription: ${about}\nmade-by: ${MADE_BY_AGENT}\n---\n\n${text}\n`, { mode: 0o600 });
    this.used(name);
    return this.skill(name, about, text);
  }

  private skill = (name: string, description: string, body: string): Skill =>
    ({ name, description, folder: path.join(this.dir, name), body, manualOnly: false, madeByAgent: true });

  private usage(): Usage {
    try {
      return JSON.parse(fs.readFileSync(this.usageFile, "utf8")) as Usage;
    } catch {
      return {};
    }
  }

  private saveUsage(usage: Usage) {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.usageFile, JSON.stringify(usage, null, 2), { mode: 0o600 });
  }
}
