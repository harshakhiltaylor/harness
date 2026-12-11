import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { HOME } from "../safety/paths.ts";

export const STATE_DIR = process.env.HARNESS_HOME ?? path.join(HOME, ".harness");

export const RULE = /^(Read|Edit|Bash)(\(.+\))?$|^WebSearch$|^WebFetch(\(domain:(\*\.)?[a-z0-9.-]+\))?$|^mcp__(\*|[\w-]+__[\w-]*\*?)$/s;
const rules = z.array(z.string().regex(RULE, "rules look like Bash(npm test *), WebFetch(domain:example.com) or mcp__server__tool")).default([]);

/** Dollars per million tokens. Only Claude models listed here can be used, so the spending limit always works. */
export const PRICES = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
};
export type ClaudeModel = keyof typeof PRICES;
export const isClaude = (name: string) => Object.hasOwn(PRICES, name);

const ModelName = z.string().refine((m) => isClaude(m) || /^[\w-]+\/\S+$/.test(m), "use a Claude model or server/model");

/** Moments at which the user's own commands can run. */
export const HOOK_EVENTS = [
  "sessionStart", // what it prints is added to the conversation
  "promptSubmit", // before a request is sent: may block it, or add what it prints
  "preToolUse", // may block the call
  "postToolUse", // an error is passed on to the model
  "stop", // when the model is done: an error sends it back to work
  "subagentStop",
  "notify", // when the harness is waiting for you
  "interrupt", // you stopped a request
  "sessionEnd",
] as const;

const Hook = z.union([
  z.string().transform((command) => ({ command })),
  z.strictObject({ command: z.string(), tools: z.string().optional() }), // tools: names such as Edit|Write or mcp__github__*
]);
export interface Hook {
  command: string;
  tools?: string | undefined;
  /** The folder of the plugin it came from. */
  pluginRoot?: string;
}
export const HookList: z.ZodType<Hook[]> = z.array(Hook);

// trusted: what it returns is the user's own, such as a local database, so it can't mislead the model.
// Program servers run as normal programs, outside the sandbox. ${NAME} in env and headers is read from the environment.
export const McpServers = z
  .record(
    z.string().regex(/^[a-zA-Z0-9-]{1,40}$/, "server names use letters, digits and dashes"),
    z.union([
      z.strictObject({ command: z.string(), args: z.array(z.string()).default([]), env: z.record(z.string(), z.string()).default({}), trusted: z.boolean().optional() }),
      z.strictObject({ url: z.url({ protocol: /^https?$/ }), headers: z.record(z.string(), z.string()).default({}), trusted: z.boolean().optional() }),
    ]),
  )
  .default({});

const Checks = z.strictObject({
  format: z.string().min(1).optional(),
  lint: z.string().min(1).optional(),
  test: z.string().min(1).optional(),
  /** How often the model may try to fix what they find. */
  rounds: z.number().int().min(0).max(10).default(3),
});
export type Checks = z.infer<typeof Checks>;

const Settings = z.strictObject({
  // A Claude model, or one on your computer as server/model, such as ollama/qwen3-coder:30b.
  model: ModelName.default("claude-opus-5-5"),
  // Conversation size for local models. More lets the model remember more, and uses more memory.
  contextTokens: z.number().int().min(4096).default(32_768),
  // Local model servers besides the usual ones, or at another address.
  servers: z
    .record(
      z.string().regex(/^[\w-]{1,40}$/, "server names use letters, digits and dashes"),
      z.strictObject({
        url: z.url({ protocol: /^https?$/ }),
        api: z.enum(["openai", "ollama"]).default("openai"),
        apiKeyEnv: z.string().optional(), // the name of an environment variable, so the key stays out of this file
        contextTokens: z.number().int().min(4096).optional(),
      }),
    )
    .default({}),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("high"),
  mode: z.enum(["default", "acceptEdits", "plan", "auto"]).default("default"),
  maxTurns: z.number().int().positive().default(50),
  maxCostUsd: z.number().positive().default(5),
  compactAtTokens: z.number().int().min(20_000).default(150_000),
  // Takes long output of earlier tool calls out of the conversation once it's half way to being summarized. The calls stay.
  pruneOutput: z.boolean().default(true),
  // Lets the model search the web and open pages. Off by default: search text leaves this computer.
  web: z.boolean().default(false),
  // Where models without their own web search look things up, such as your own SearXNG. %s stands for the query.
  webSearchUrl: z.string().refine((u) => u.includes("%s") && /^https?:$/.test(URL.parse(u.replace("%s", "x"))?.protocol ?? ""), "use a web address with %s in it").optional(),
  // Lets the model write scripts that call its tools.
  scripts: z.boolean().default(true),
  // Lets the model keep notes without asking, unless it has read something from the web or an outside tool.
  autoMemory: z.boolean().default(false),
  // The most characters of notes that every conversation gets. Notes under a topic don't count.
  memoryLimit: z.number().int().min(500).max(50_000).default(4000),
  // Describes only the main tools to the model, which looks up the rest when it needs them. "auto": when all of them would take
  // more than a tenth of what the model can hold, as with small local models.
  leanTools: z.enum(["auto", "on", "off"]).default("auto"),
  // Skills the agent wrote are put away after this many days without use. 0 keeps them.
  skillArchiveDays: z.number().int().min(0).default(30),
  // After this many requests, a look back over the conversation suggests notes and skills, which wait for you. 0 turns it off.
  reviewEvery: z.number().int().min(0).default(10),
  // The model for that look back, such as a cheaper one. Defaults to the one in use.
  reviewModel: ModelName.optional(),
  // The model to plan with in plan mode. The usual one then carries the plan out.
  planModel: ModelName.optional(),
  // The model to offer the work to when the usual one gets stuck.
  escalateTo: ModelName.optional(),
  // A model on this computer that turns text into vectors, so CodeSearch finds passages by meaning too.
  embedModel: z.string().regex(/^[\w-]+\/\S+$/, "use server/model, such as ollama/nomic-embed-text").optional(),
  // How answers are written: the name of a file in styles/, or one that comes with the harness.
  outputStyle: z.string().default("default"),
  mcpServers: McpServers,
  // Language servers besides the usual ones.
  lsp: z.record(z.string(), z.strictObject({ command: z.array(z.string()).min(1), extensions: z.array(z.string().startsWith(".")) })).default({}),
  // Commands that check the model's work, for each project folder. "*" is for all others.
  checks: z.record(z.string(), Checks).default({}),
  // Commits the files a request changed, once it's done.
  autoCommit: z.boolean().default(false),
  // Sends the model back once if it changed code without running anything. Not needed where there are checks.
  verify: z.boolean().default(true),
  // Asks before anything that could carry information out, once there is text from outside in the conversation.
  outsideGuard: z.boolean().default(true),
  // Where to report what the agent does, as OpenTelemetry traces: names, times, sizes and costs only.
  traces: z.url({ protocol: /^https?$/ }).optional(),
  // A model to ask for a second opinion.
  advisor: ModelName.optional(),
  // Named sets of settings that replace the ones above, for --profile.
  profiles: z.record(z.string().regex(/^[\w-]{1,40}$/, "profile names use letters, digits and dashes"), z.record(z.string(), z.unknown())).default({}),
  // How many subagents or reads may run at once. Defaults to 4 for Claude and 1 for local models.
  parallel: z.number().int().min(1).max(8).optional(),
  // The model that checks commands in auto mode. Defaults to the one in use.
  autoModel: z.string().optional(),
  permissions: z.strictObject({ allow: rules.refine((l) => !l.includes("mcp__*"), "allow MCP tools one server at a time"), ask: rules, deny: rules }).prefault({}),
  // Shell commands that get the details as JSON on stdin. Any exit code but 0 is an objection.
  hooks: z.strictObject(Object.fromEntries(HOOK_EVENTS.map((e) => [e, HookList.default([])])) as Record<(typeof HOOK_EVENTS)[number], z.ZodDefault<typeof HookList>>).prefault({}),
  ui: z.strictObject({
    theme: z.enum(["dark", "light", "high-contrast", "plain"]).default("dark"),
    vim: z.boolean().default(false),
    fullscreen: z.boolean().default(false),
    notifications: z.enum(["off", "bell", "desktop"]).default("bell"),
    // A shell command whose output replaces the status line. Gets the details as JSON on stdin.
    statusLine: z.string().optional(),
    // Extra shortcuts, such as { "ctrl+g": "/diff" }.
    keys: z.record(z.string().regex(/^((ctrl|alt|shift)\+)*[a-z0-9]+$/, "keys look like ctrl+g or alt+m"), z.string()).default({}),
  }).prefault({}),
});
export type Settings = z.infer<typeof Settings>;
export type Mode = Settings["mode"];

// A cloned repository can make the harness stricter, never looser: its settings
// may add ask and deny rules, and anything else is rejected.
const ProjectSettings = z.strictObject({
  permissions: z.strictObject({ ask: rules, deny: rules }).prefault({}),
});

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`${file}: ${(err as Error).message}`);
  }
}

function parse<T extends z.ZodType>(schema: T, file: string): z.infer<T> {
  const result = schema.safeParse(readJson(file));
  // Stop rather than run with rules the user thinks are active but aren't.
  if (!result.success) throw new Error(`${file} is not valid:\n${z.prettifyError(result.error)}`);
  return result.data;
}

/** Changes one setting in the user's file, such as ui.theme. Undefined takes it out. Nothing is saved unless the result is valid. */
export function saveSetting(name: string | string[], value: unknown, stateDir = STATE_DIR): string {
  const named = path.join(stateDir, "settings.json");
  const file = fs.existsSync(named) ? fs.realpathSync(named) : named; // it may be a link to somebody's dotfiles
  const all = readJson(file) as Record<string, unknown>;
  const keys = typeof name === "string" ? name.split(".") : name;
  let at = all;
  for (const key of keys.slice(0, -1)) {
    if (!Object.hasOwn(at, key)) at[key] = {};
    const next = at[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) throw new Error(`There is no setting ${keys.join(".")}.`);
    at = next as Record<string, unknown>;
  }
  if (value === undefined) delete at[keys.at(-1)!];
  else at[keys.at(-1)!] = value;
  const result = Settings.safeParse(all);
  if (!result.success) throw new Error(`Not saved:\n${z.prettifyError(result.error)}`);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.new`, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(`${file}.new`, file);
  return file;
}

export const projectSlug = (root: string) => root.replace(/[^A-Za-z0-9]+/g, "-");

/** Objects are combined, so a profile can change only ui.theme. Lists and plain values are replaced. */
function combine(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const old = Object.hasOwn(base, k) ? base[k] : undefined;
    Object.defineProperty(out, k, { value: isObject(old) && isObject(v) ? combine(old, v) : v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

/** The commands that check work in this folder. */
export function checksFor(settings: Settings, root: string): Checks | null {
  const expand = (folder: string) => (folder.startsWith("~/") ? path.join(HOME, folder.slice(2)) : folder.replace(/(?<=.)\/$/, ""));
  return Object.entries(settings.checks).find(([folder]) => folder !== "*" && expand(folder) === root)?.[1] ?? settings.checks["*"] ?? null;
}

export function loadSettings(root: string, stateDir = STATE_DIR, profile?: string): Settings {
  const file = path.join(stateDir, "settings.json");
  let user = parse(Settings, file);
  if (profile !== undefined) {
    if (!Object.hasOwn(user.profiles, profile)) throw new Error(`There is no profile "${profile}". ${Object.keys(user.profiles).length ? `There is ${Object.keys(user.profiles).join(", ")}.` : `Add it under "profiles" in ${file}.`}`);
    const all = combine(readJson(file) as Record<string, unknown>, user.profiles[profile]!);
    const result = Settings.safeParse(all);
    if (!result.success) throw new Error(`The profile "${profile}" in ${file} is not valid:\n${z.prettifyError(result.error)}`);
    user = result.data;
  }
  const project = parse(ProjectSettings, path.join(root, ".harness", "settings.json"));
  user.permissions.ask.push(...project.permissions.ask);
  user.permissions.deny.push(...project.permissions.deny);
  return user;
}
