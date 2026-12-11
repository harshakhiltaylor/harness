// Plugins: folders of skills, commands, agent types, hooks and MCP servers that are installed together.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { git } from "../agent/worktree.ts";
import { HOOK_EVENTS, HookList, McpServers, type Settings, STATE_DIR } from "../config/settings.ts";
import { isInside } from "../safety/paths.ts";

const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/;
const Manifest = z.strictObject({
  name: z.string().regex(NAME, "plugin names use small letters, digits and dashes"),
  description: z.string().default(""),
  version: z.string().optional(),
  hooks: z.partialRecord(z.enum(HOOK_EVENTS), HookList).default({}),
  mcpServers: McpServers,
});
export type Manifest = z.infer<typeof Manifest>;

const folder = (stateDir: string) => path.join(stateDir, "plugins");

function readManifest(dir: string): Manifest {
  const file = path.join(dir, "plugin.json");
  if (!fs.existsSync(file)) throw new Error("there is no plugin.json in it");
  const result = Manifest.safeParse(JSON.parse(fs.readFileSync(file, "utf8")));
  if (!result.success) throw new Error(`plugin.json is not valid:\n${z.prettifyError(result.error)}`);
  return result.data;
}

export function installedPlugins(stateDir = STATE_DIR): { dir: string; manifest: Manifest }[] {
  if (!fs.existsSync(folder(stateDir))) return [];
  return fs.readdirSync(folder(stateDir)).filter((n) => NAME.test(n)).sort().map((name) => {
    const dir = path.join(folder(stateDir), name);
    try {
      return { dir, manifest: readManifest(dir) };
    } catch (err) {
      throw new Error(`Plugin ${name}: ${(err as Error).message}`);
    }
  });
}

/** Adds the hooks and MCP servers of installed plugins to the settings. Skills and agent types are found by their folders. */
export function applyPlugins(settings: Settings, stateDir = STATE_DIR) {
  for (const { dir, manifest } of installedPlugins(stateDir)) {
    for (const [event, hooks] of Object.entries(manifest.hooks)) {
      settings.hooks[event as keyof Settings["hooks"]].push(...hooks!.map((h) => ({ ...h, pluginRoot: dir })));
    }
    for (const [name, { trusted: _, ...server }] of Object.entries(manifest.mcpServers)) { // whom to trust is for the user to say
      const here = (s: string) => s.replaceAll("${PLUGIN_ROOT}", dir);
      settings.mcpServers[`${manifest.name}-${name}`] =
        "url" in server ? server : { ...server, command: here(server.command), args: server.args.map(here) };
    }
  }
}

/** Everything in a plugin that will run or be told to the model, for the user to check before installing. */
export function contents(dir: string, m: Manifest): string[] {
  const names = (sub: string) => {
    const d = path.join(dir, sub);
    return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => !f.startsWith(".")).map((f) => f.replace(/\.md$/, "")) : [];
  };
  const list = (label: string, items: string[]) => (items.length ? [`${label}: ${items.join(", ")}`] : []);
  return [
    ...list("Skills", names("skills")), ...list("Commands", names("commands")), ...list("Agent types", names("agents")),
    ...Object.entries(m.hooks).flatMap(([event, hooks]) => hooks!.map((h) => `Runs on ${event}: ${h.command}`)),
    ...Object.entries(m.mcpServers).map(([name, s]) => `MCP server ${name}: ${"url" in s ? s.url : [s.command, ...s.args].join(" ")}`),
  ];
}

/** Copies a plugin from a folder or git address. `approve` sees what's inside and has the last word. */
export async function install(
  source: string, approve: (m: Manifest, contents: string[]) => Promise<boolean>, stateDir = STATE_DIR,
): Promise<Manifest | null> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "harness-plugin-"));
  const copy = path.join(tmp, "plugin");
  try {
    if (fs.existsSync(source)) fs.cpSync(source, copy, { recursive: true, verbatimSymlinks: true });
    else if (/^(https:\/\/|ssh:\/\/|git@)\S+$/.test(source)) await git(tmp, "clone", "-q", "--depth", "1", "--", source, copy);
    else throw new Error(`${source} is neither a folder nor a git address`);
    fs.rmSync(path.join(copy, ".git"), { recursive: true, force: true });
    const root = fs.realpathSync.native(copy);
    for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isSymbolicLink()) continue;
      const link = path.join(entry.parentPath, entry.name);
      if (!fs.existsSync(link) || !isInside(root, fs.realpathSync.native(link))) throw new Error(`it has a link that leads outside: ${path.relative(root, link)}`);
    }
    const manifest = readManifest(root);
    if (!(await approve(manifest, contents(root, manifest)))) return null;
    const target = path.join(folder(stateDir), manifest.name);
    fs.mkdirSync(folder(stateDir), { recursive: true, mode: 0o700 });
    fs.rmSync(target, { recursive: true, force: true });
    fs.cpSync(root, target, { recursive: true, verbatimSymlinks: true });
    return manifest;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export function uninstall(name: string, stateDir = STATE_DIR) {
  const dir = path.join(folder(stateDir), name);
  if (!NAME.test(name) || !fs.existsSync(dir)) throw new Error(`there is no plugin named ${name}`);
  fs.rmSync(dir, { recursive: true });
}
