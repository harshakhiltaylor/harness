// Skills: instructions the model loads only when a task calls for them. Each is a folder with a SKILL.md
// that starts with a name and description. A commands/<name>.md file is a skill only the user can run.
// Agent types, in agents/<name>.md, are read the same way.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STATE_DIR } from "../config/settings.ts";
import { isInside, isSecret } from "../safety/paths.ts";
import type { Limits } from "../safety/permissions.ts";
import { clip, redact } from "../safety/text.ts";

export interface Skill {
  name: string;
  description: string;
  folder: string;
  body: string;
  /** Only runs when the user types /name. */
  manualOnly: boolean;
  /** Comes from an MCP server, so it's someone else's text. */
  outside?: boolean;
  /** The agent wrote it, so it may change it, and it's put away when nobody uses it. */
  madeByAgent?: boolean;
}

/** A kind of subagent. */
export interface AgentKind {
  name: string;
  description: string;
  prompt: string;
  /** The only tools it gets. Unset means everything a subagent may have. */
  tools?: string[];
  model?: string;
  readOnly: boolean;
  /** Written by the user, or built in. A project's agent types are only conventions, not rules. */
  trusted: boolean;
}

/** Reads the simple "key: value" header, including values folded over indented lines. */
export function parseSkill(text: string): { fields: Record<string, string>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  let key = "";
  for (const line of m[1]!.split(/\r?\n/)) {
    const pair = /^([\w-]+):\s*(.*)$/.exec(line);
    if (pair) {
      key = pair[1]!;
      fields[key] = pair[2]!.replace(/^[>|][+-]?$/, "").replace(/^(["'])(.*)\1$/, "$2");
    } else if (key && /^\s+\S/.test(line)) {
      fields[key] = `${fields[key]} ${line.trim()}`.trim();
    }
  }
  return { fields, body: m[2]! };
}

export interface Source {
  dir: string;
  /** Links may not lead out of this folder. Null for the user's own files. */
  within: string | null;
  prefix: string;
}

/** Where to look, most trusted first. The first to use a name keeps it, so a project can't replace one of yours. */
export function sources(root: string, stateDir: string): Source[] {
  const plugins = path.join(stateDir, "plugins");
  return [
    { dir: stateDir, within: null, prefix: "" },
    ...listDir(plugins).map((name) => ({ dir: path.join(plugins, name), within: path.join(plugins, name), prefix: `${name}:` })),
    { dir: path.join(root, ".harness"), within: root, prefix: "" },
    { dir: path.join(root, ".claude"), within: root, prefix: "" },
    { dir: fileURLToPath(new URL("../../builtin", import.meta.url)), within: null, prefix: "" },
  ];
}

export const listDir = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.startsWith(".")).sort() : []);

interface Definition {
  source: Source;
  name: string;
  file: string;
  fields: Record<string, string>;
  body: string;
}

/** Where the file really is, or null if a project or plugin linked it to a private one. Throws if it isn't there. */
export function realFile(source: Source, relative: string): string | null {
  const file = fs.realpathSync.native(path.join(source.dir, relative));
  return source.within && (!isInside(fs.realpathSync.native(source.within), file) || isSecret(file)) ? null : file;
}

function readDefinition(source: Source, relative: string, fallbackName: string): Definition | null {
  try {
    const file = realFile(source, relative);
    if (!file) return null;
    const { fields, body } = parseSkill(fs.readFileSync(file, "utf8"));
    const name = fields.name || fallbackName;
    return /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name) ? { source, name: source.prefix + name, file, fields, body } : null;
  } catch {
    return null; // not there, or not readable
  }
}

const describe = (d: Definition) => clip(redact(d.fields.description || d.body.trim().split("\n")[0]!), 1000);

export function loadSkills(root: string, stateDir = STATE_DIR): Map<string, Skill> {
  const skills = new Map<string, Skill>();
  const add = (d: Definition | null, manualOnly: boolean) => {
    if (!d || skills.has(d.name)) return;
    skills.set(d.name, {
      name: d.name, description: describe(d), folder: path.dirname(d.file), body: clip(redact(d.body.trim()), 40_000), manualOnly,
      ...(d.source.dir === stateDir && d.fields["made-by"] === "harness" ? { madeByAgent: true } : {}),
    });
  };
  for (const source of sources(root, stateDir)) {
    for (const name of listDir(path.join(source.dir, "skills"))) {
      const d = readDefinition(source, path.join("skills", name, "SKILL.md"), name);
      add(d, d?.fields["disable-model-invocation"] === "true");
    }
    for (const file of listDir(path.join(source.dir, "commands")).filter((f) => f.endsWith(".md"))) {
      add(readDefinition(source, path.join("commands", file), file.slice(0, -3)), true);
    }
  }
  return skills;
}

/** A way of writing answers. */
export interface Style {
  name: string;
  description: string;
  text: string;
}

/** Only the user's own and the ones that come with the harness: a project doesn't decide how answers are written. */
export function loadStyles(stateDir = STATE_DIR): Map<string, Style> {
  const styles = new Map<string, Style>();
  for (const source of sources("", stateDir).filter((s) => s.within === null)) {
    for (const file of listDir(path.join(source.dir, "styles")).filter((f) => f.endsWith(".md"))) {
      const d = readDefinition(source, path.join("styles", file), file.slice(0, -3));
      if (d && !styles.has(d.name)) styles.set(d.name, { name: d.name, description: describe(d), text: clip(redact(d.body.trim()), 10_000) });
    }
  }
  return styles;
}

/** A way of working for the whole conversation, with fewer tools or only certain files. */
export interface Role extends Limits {
  description: string;
  prompt: string;
  model?: string | undefined;
  trusted: boolean;
}

const listField = (text: string | undefined) => text?.replace(/[[\]"']/g, "").split(",").map((t) => t.trim()).filter(Boolean);

export function loadRoles(root: string, stateDir = STATE_DIR): Map<string, Role> {
  const roles = new Map<string, Role>();
  // A role is a limit, so a project can't put a looser one in place of one that comes with the harness.
  const all = sources(root, stateDir);
  for (const source of [...all.filter((s) => s.within === null), ...all.filter((s) => s.within !== null)]) {
    for (const file of listDir(path.join(source.dir, "roles")).filter((f) => f.endsWith(".md"))) {
      const d = readDefinition(source, path.join("roles", file), file.slice(0, -3));
      if (!d || roles.has(d.name)) continue;
      const trusted = source.within === null;
      // As with agent types, only the user decides where code is sent.
      roles.set(d.name, {
        name: d.name, description: describe(d), prompt: clip(redact(d.body.trim()), 20_000), trusted,
        tools: listField(d.fields.tools), files: d.fields.files?.split(",").map((f) => f.trim()).filter(Boolean), model: trusted ? d.fields.model : undefined,
      });
    }
  }
  return roles;
}

const BUILT_IN_AGENTS: AgentKind[] = [
  { name: "explore", description: "can only read; for broad searches whose details you don't need", prompt: "", tools: ["Read", "Glob", "Grep", "CodeMap", "CodeSearch", "Bash", "Lsp"], readOnly: true, trusted: true },
  { name: "general", description: "can also change files and run commands, with the same approvals as you", prompt: "", readOnly: false, trusted: true },
];

export function loadAgentKinds(root: string, stateDir = STATE_DIR): Map<string, AgentKind> {
  const kinds = new Map(BUILT_IN_AGENTS.map((k) => [k.name, k]));
  for (const source of sources(root, stateDir)) {
    for (const file of listDir(path.join(source.dir, "agents")).filter((f) => f.endsWith(".md"))) {
      const d = readDefinition(source, path.join("agents", file), file.slice(0, -3));
      if (!d || kinds.has(d.name)) continue;
      const trusted = source.within === null;
      kinds.set(d.name, {
        name: d.name,
        description: describe(d),
        prompt: clip(redact(d.body.trim()), 40_000),
        tools: listField(d.fields.tools),
        // Which model runs decides where code is sent and what it costs, so only the user can choose it.
        model: trusted ? d.fields.model : undefined,
        readOnly: d.fields["read-only"] === "true" || d.fields.permissionMode === "plan",
        trusted,
      });
    }
  }
  return kinds;
}

export const skillText = (s: Skill, args = "") => {
  const body = s.body.includes("$ARGUMENTS") ? s.body.replaceAll("$ARGUMENTS", () => args) : s.body + (args && `\n\nThe user added: ${args}`);
  return `<skill name="${s.name}" folder="${s.folder}">\n${body}\n</skill>`;
};
