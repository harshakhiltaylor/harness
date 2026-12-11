// `harness --acp`: an agent for editors such as Zed, JetBrains IDEs and Neovim. JSON-RPC, one message a line.
// Files are read and written here rather than through the editor, so that the same checks apply as everywhere else.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { Session } from "../agent/session.ts";
import { EFFORTS, useModel } from "../commands/settings.ts";
import { McpServers, type Mode, type Settings } from "../config/settings.ts";
import { listModels } from "../models/open.ts";
import { clip } from "../safety/text.ts";
import { type AcpFrontend, acpFrontend, type Editor } from "../ui/acp.ts";
import type { Host, Typed } from "../ui/frontend.ts";
import { type App, MODES } from "./app.ts";

const VERSION = 1;
/** Commands that make no sense here: the editor keeps the list of conversations, and has its own look. */
const NOT_HERE = new Set(["/exit", "/vim", "/theme", "/resume", "/clear", "/branch", "/handoff", "/search"]);
const commandsOf = (app: App) => app.commands().filter((c) => !NOT_HERE.has(c.name));
const MODE_ABOUT: Record<Mode, string> = {
  default: "Asks before changes and commands", acceptEdits: "Changes files without asking", plan: "Looks around and makes a plan, without changing anything",
  auto: "A second model approves what looks safe",
};

class RpcError extends Error {
  code: number;
  data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}
const invalid = (message: string) => new RpcError(-32602, message);

const Pairs = z.array(z.object({ name: z.string(), value: z.string() })).default([]);
const Server = z.union([
  z.object({ type: z.enum(["http"]), name: z.string(), url: z.string(), headers: Pairs }),
  z.object({ name: z.string(), command: z.string(), args: z.array(z.string()).default([]), env: Pairs }),
]);
const Opening = z.object({ cwd: z.string(), mcpServers: z.array(z.unknown()).default([]) });
const Reopening = Opening.extend({ sessionId: z.string() });
const Content = z.array(z.looseObject({ type: z.string() }));
const Params = {
  initialize: z.object({ protocolVersion: z.number(), clientCapabilities: z.looseObject({ session: z.looseObject({ notices: z.unknown() }).partial().nullish() }).nullish() }),
  "session/new": Opening,
  "session/load": Reopening,
  "session/resume": Reopening.partial({ mcpServers: true }),
  "session/list": z.object({ cwd: z.string().nullish(), cursor: z.string().nullish() }),
  "session/close": z.object({ sessionId: z.string() }),
  "session/prompt": z.object({ sessionId: z.string(), prompt: Content }),
  "session/set_mode": z.object({ sessionId: z.string(), modeId: z.string() }),
  "session/set_config_option": z.object({ sessionId: z.string(), configId: z.string(), value: z.union([z.string(), z.boolean()]) }),
};
type Method = keyof typeof Params;

/** What the user sent, as one text. Files in the project are mentioned rather than copied, so that the usual rules decide. */
export function promptText(blocks: z.infer<typeof Content>, root: string): string {
  const place = (uri: unknown) => {
    try {
      const file = fileURLToPath(String(uri));
      const inside = path.relative(root, file);
      return inside && !inside.startsWith("..") && !/\s/.test(inside) ? `@${inside}` : file;
    } catch {
      return String(uri);
    }
  };
  return blocks.map((b) => {
    if (b.type === "text") return String(b.text ?? "");
    if (b.type === "resource_link") return ` ${place(b.uri)} `;
    const r = b.type === "resource" ? (b.resource as { uri?: unknown; text?: unknown } | undefined) : undefined;
    if (typeof r?.text === "string") return `\n<from-editor place=${JSON.stringify(place(r.uri))}>\n${clip(r.text, 100_000)}\n</from-editor>\n`;
    throw invalid(`this agent can't use content of type ${b.type}`);
  }).join("").trim();
}

interface Open {
  app: App;
  front: AcpFrontend;
  over: Promise<void>;
}

export interface AcpOptions {
  version: string;
  /** Settings for a folder, with the command-line options applied. Throws if it can't be worked in. */
  settingsFor(cwd: string): { root: string; settings: Settings };
  open(root: string, settings: Settings, opts: { session: Session | null; makeFrontend(host: Host): AcpFrontend }): Promise<{ app: App; problems: string[] }>;
}

/** Serves one editor until it closes the connection. */
export async function serveAcp(input: NodeJS.ReadableStream, write: (line: string) => void, opts: AcpOptions): Promise<void> {
  const send = (message: object) => write(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const asked = new Map<number, { resolve(result: unknown): void; reject(err: Error): void }>();
  const sessions = new Map<string, Open>();
  let count = 0;
  let ready = false;

  const editor: Editor = {
    notices: false,
    notify: (method, params) => send({ method, params }),
    request: (method, params, signal) => new Promise((resolve, reject) => {
      const id = ++count;
      const drop = () => asked.delete(id) && reject(new Error("cancelled"));
      signal?.addEventListener("abort", drop, { once: true });
      asked.set(id, { resolve: (r) => (signal?.removeEventListener("abort", drop), resolve(r)), reject });
      send({ id, method, params });
    }),
  };

  const at = (id: string): Open => {
    const open = sessions.get(id);
    if (!open) throw new RpcError(-32002, "There is no such session.", { sessionId: id });
    return open;
  };

  async function options({ app }: Open): Promise<object[]> {
    const { settings, model } = app.parts;
    const models = await listModels(settings).catch(() => []);
    const option = (id: string, name: string, category: string, currentValue: string, values: string[]) =>
      ({ id, name, category, type: "select", currentValue, options: [...new Set([currentValue, ...values])].map((value) => ({ value, name: value })) });
    return [option("mode", "Mode", "mode", app.agent.mode, MODES), option("model", "Model", "model", model.name, models), option("effort", "Effort", "thought_level", settings.effort, EFFORTS)];
  }
  const modes = (o: Open) => ({ currentModeId: o.app.agent.mode, availableModes: MODES.map((id) => ({ id, name: id, description: MODE_ABOUT[id] })) });
  const setMode = (o: Open, mode: string) => {
    if (!MODES.includes(mode as Mode)) throw invalid(`There is no mode "${mode}".`);
    o.app.agent.setMode(mode as Mode);
    o.front.refresh();
  };

  /** Starts a conversation, or goes on with one. */
  async function start({ cwd, mcpServers = [] }: { cwd: string; mcpServers?: unknown[] | undefined }, id?: string): Promise<{ id: string; open: Open; session: Session }> {
    if (!path.isAbsolute(cwd)) throw invalid("cwd has to be an absolute path.");
    let place: ReturnType<AcpOptions["settingsFor"]>;
    try {
      place = opts.settingsFor(cwd);
    } catch (err) {
      throw invalid((err as Error).message);
    }
    const { root, settings } = place;
    const session = id === undefined ? null : Session.find(root, id);
    if (id !== undefined && !session) throw new RpcError(-32002, "There is no such session.", { sessionId: id });
    const given = mcpServers.flatMap((s) => {
      const parsed = Server.safeParse(s);
      if (!parsed.success) return []; // a kind we don't have
      const server = parsed.data;
      const pairs = (list: { name: string; value: string }[]) => Object.fromEntries(list.map((p) => [p.name, p.value]));
      const name = server.name.replace(/[^a-zA-Z0-9-]+/g, "-").slice(0, 40) || "editor";
      return [[name, "url" in server ? { url: server.url, headers: pairs(server.headers) } : { command: server.command, args: server.args, env: pairs(server.env) }]];
    });
    const checked = McpServers.safeParse(Object.fromEntries(given));
    if (!checked.success) throw invalid(z.prettifyError(checked.error));
    settings.mcpServers = { ...checked.data, ...settings.mcpServers }; // the user's own win

    let front!: AcpFrontend;
    let name = id ?? "";
    const { app, problems } = await opts.open(root, settings, {
      session,
      // The name is known once there is a session, and nothing is said before that.
      makeFrontend: (host) => (front = acpFrontend(host, root, name, { ...editor, notify: (method, params) => editor.notify(method, { ...params, sessionId: name }), request: (method, params, signal) => editor.request(method, { ...params, sessionId: name }, signal) })),
    });
    name = app.parts.session.id;
    const before = sessions.get(name);
    if (before) await close(name); // opened twice: the newer one goes on
    const open: Open = { app, front, over: Promise.resolve() };
    sessions.set(name, open);
    // After the reply, so that the editor knows the session these are about.
    setImmediate(() => {
      const commands = commandsOf(app);
      editor.notify("session/update", { sessionId: name, update: { sessionUpdate: "available_commands_update", availableCommands: commands.map((c) => ({ name: c.name.slice(1), description: c.about || c.name, input: { hint: "" } })) } });
      problems.forEach((p) => front.ui.info(p));
      open.over = app.check(app.parts.model).then(() => app.loop());
    });
    return { id: name, open, session: app.parts.session };
  }

  async function close(id: string) {
    const open = sessions.get(id);
    if (!open) return;
    sessions.delete(id);
    open.front.close();
    await open.over;
    await open.app.close();
  }

  const methods: { [M in Method]: (params: z.infer<(typeof Params)[M]>) => Promise<object> } = {
    async initialize({ clientCapabilities }) {
      ready = true;
      editor.notices = Boolean(clientCapabilities?.session?.notices);
      return {
        protocolVersion: VERSION,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true }, mcpCapabilities: { http: true, sse: false }, sessionCapabilities: { list: {}, resume: {}, close: {} } },
        agentInfo: { name: "harness", title: "harness", version: opts.version }, authMethods: [],
      };
    },
    async "session/new"(p) {
      const { id, open } = await start(p);
      return { sessionId: id, modes: modes(open), configOptions: await options(open) };
    },
    async "session/load"(p) {
      const { open, session } = await start(p, p.sessionId);
      const { points, messages } = session;
      open.front.replay(points.map((t, i) => ({ text: t.text, messages: (points[i + 1]?.before ?? messages).slice(t.before.length) })));
      return { modes: modes(open), configOptions: await options(open) };
    },
    async "session/resume"(p) {
      const { open } = await start(p, p.sessionId);
      return { modes: modes(open), configOptions: await options(open) };
    },
    async "session/list"({ cwd, cursor }) {
      if (cursor) throw invalid("There is only one page.");
      const { root } = opts.settingsFor(cwd ?? process.cwd());
      return { sessions: Session.list(root).map((s) => ({ sessionId: s.id, cwd: cwd ?? root, title: clip(s.title.replace(/\s+/g, " "), 100), updatedAt: s.when.toISOString() })) };
    },
    async "session/close"({ sessionId }) {
      await close(sessionId);
      return {};
    },
    async "session/prompt"({ sessionId, prompt }) {
      const { app, front } = at(sessionId);
      const text = promptText(prompt, app.parts.root);
      if (!text) return { stopReason: "end_turn" };
      // Only a command that exists is one. Anything else, such as a path, is for the model.
      const isCommand = commandsOf(app).some((c) => c.name === text.split(/\s/)[0]);
      const line: Typed = isCommand ? text : { request: text };
      return { stopReason: await front.prompt(line) };
    },
    async "session/set_mode"({ sessionId, modeId }) {
      setMode(at(sessionId), modeId);
      return {};
    },
    async "session/set_config_option"({ sessionId, configId, value }) {
      const open = at(sessionId);
      const found = ((await options(open)) as { id: string; options: { value: string }[] }[]).find((o) => o.id === configId);
      if (!found?.options.some((o) => o.value === value)) throw invalid(`"${value}" can't be used for ${configId}.`);
      if (configId === "mode") setMode(open, String(value));
      else if (configId === "effort") open.app.parts.settings.effort = value as Settings["effort"];
      else await useModel(open.app, String(value));
      return { configOptions: await options(open) };
    },
  };

  async function handle(message: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { message?: unknown } }) {
    const { id, method, params } = message;
    if (method === undefined) {
      const waiting = asked.get(id as number);
      asked.delete(id as number);
      return message.error ? waiting?.reject(new Error(String(message.error.message))) : waiting?.resolve(message.result);
    }
    if (id === undefined) {
      if (method === "session/cancel") sessions.get(String((params as { sessionId?: unknown } | undefined)?.sessionId))?.front.cancel();
      return; // others can be ignored
    }
    try {
      if (!ready && method !== "initialize") throw new RpcError(-32600, "Call initialize first.");
      if (typeof method !== "string" || !Object.hasOwn(Params, method)) throw new RpcError(-32601, `There is no method ${String(method)}.`);
      const parsed = Params[method as Method].safeParse(params ?? {});
      if (!parsed.success) throw invalid(z.prettifyError(parsed.error));
      send({ id, result: await (methods[method as Method] as (p: unknown) => Promise<object>)(parsed.data) });
    } catch (err) {
      const known = err instanceof RpcError;
      send({ id, error: { code: known ? err.code : -32603, message: (err as Error).message, ...(known && err.data ? { data: err.data } : {}) } });
    }
  }

  const lines = readline.createInterface({ input });
  for await (const line of lines) {
    if (!line.trim()) continue;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "This isn't JSON." } });
      continue;
    }
    if (!message || typeof message !== "object" || Array.isArray(message)) send({ id: null, error: { code: -32600, message: "This isn't a request." } });
    else void handle(message);
  }
  await Promise.all([...sessions.keys()].map(close));
}

/** The harness's own version. */
export const ownVersion = () => String(JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version ?? "0");
