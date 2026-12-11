// Extensions: your own TypeScript that adds tools, commands and event handlers. Each runs in a sandboxed process of its own,
// so an extension can do what the model can do, with the same checks, and no more.
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { HOOK_EVENTS, STATE_DIR } from "../config/settings.ts";
import { clip, redact } from "../safety/text.ts";
import { type CallTool, ScriptProcess } from "../scripts/process.ts";
import type { Tool } from "../tools/tool.ts";
import type { HookResult } from "./hooks.ts";
import { type Extras, PANEL_STYLES } from "../ui/frontend.ts";
import { listDir } from "./skills.ts";

const NAME = /^[a-z][a-z0-9_-]{0,40}$/i;
const Registered = z.object({
  tools: z.array(z.object({ name: z.string().regex(NAME), description: z.string().max(4000), input: z.looseObject({ type: z.literal("object") }) })).max(30),
  commands: z.array(z.object({ name: z.string().regex(NAME), about: z.string().max(300) })).max(30),
  events: z.array(z.enum(HOOK_EVENTS)),
  // Keys that edit text or work the interface can't be taken.
  keys: z.array(z.object({ key: z.string().regex(/^(alt\+[ace-eg-oq-z0-9]|f([1-9]|1[0-2]))$/, "a key has to be f1 to f12, or alt+ a letter or digit other than b, d, f and p"), command: z.string().regex(/^\/\S/) })).max(10),
});
const Shown = z.union([
  z.object({ status: z.string() }),
  z.object({ panel: z.array(z.object({ text: z.string(), style: z.enum(PANEL_STYLES).optional().catch(undefined) })) }),
]);

interface Extension {
  name: string;
  source: string;
  process: ScriptProcess;
  registered: z.infer<typeof Registered>;
}
interface Display {
  status: string;
  panel: Extras["panels"][number]["lines"];
}

export class Extensions {
  /** One line for each extension, for /extensions. */
  status: string[] = [];
  readonly folder: string;
  private list: Extension[] = [];
  private say: (text: string) => void = () => {};
  private changed: () => void = () => {};
  private changing: NodeJS.Timeout | undefined;
  private shown = new Map<string, Display>();

  constructor(stateDir = STATE_DIR) {
    this.folder = path.join(stateDir, "extensions");
  }

  /** @param changed called when they want to show something else, at most 10 times a second */
  onMessage(say: (text: string) => void, changed: () => void) {
    this.say = say;
    this.changed = changed;
  }

  /** What they show in the interface, short enough to leave room for everything else. */
  extras(): Extras {
    const shown = [...this.shown].map(([from, d]) => ({ from, ...d }));
    return {
      status: shown.filter((d) => d.status).map(({ from, status }) => ({ from, text: status })),
      panels: shown.filter((d) => d.panel.length).map(({ from, panel }) => ({ from, lines: panel })).slice(0, 3),
      keys: Object.fromEntries(this.list.flatMap((e) => e.registered.keys.map((k) => [k.key, k.command]))),
    };
  }

  private show(name: string, message: object) {
    const given = Shown.safeParse(message);
    if (!given.success) return;
    const line = (text: string) => redact(text.slice(0, 2000)).replace(/\s+/g, " ").slice(0, 200);
    const display = this.shown.get(name) ?? { status: "", panel: [] };
    if ("status" in given.data) display.status = line(given.data.status).slice(0, 60);
    else display.panel = given.data.panel.slice(0, 6).map((l) => ({ ...l, text: line(l.text) }));
    this.shown.set(name, display);
    this.changing ??= setTimeout(() => {
      this.changing = undefined;
      this.changed();
    }, 100).unref();
  }

  /** Starts them all, or starts them again after a change. One that doesn't work is reported and left out. */
  async load(): Promise<void> {
    this.close();
    const files = listDir(this.folder).filter((f) => /^[a-z0-9][\w-]{0,40}\.[jt]s$/i.test(f));
    const taken = new Set<string>();
    for (const file of files) {
      const name = file.slice(0, -3);
      try {
        const source = fs.readFileSync(path.join(this.folder, file), "utf8");
        const { process, registered } = await this.start(name, source);
        const clash = registered.tools.find((t) => taken.has(t.name));
        if (clash) {
          process.end();
          throw new Error(`another extension already has a tool named ${clash.name}`);
        }
        registered.tools.forEach((t) => taken.add(t.name));
        this.list.push({ name, source, process, registered });
        const parts = [...registered.tools.map((t) => `tool ${t.name}`), ...registered.commands.map((c) => `/${c.name}`), ...registered.events.map((e) => `on ${e}`), ...registered.keys.map((k) => `${k.key} for ${k.command}`)];
        this.status.push(`${name}  ${parts.join(", ") || "adds nothing"}`);
      } catch (err) {
        const why = err instanceof z.ZodError ? z.prettifyError(err) : (err as Error).message;
        this.status.push(`${name}  failed: ${clip(why, 500)}`);
      }
    }
  }

  private async start(name: string, source: string) {
    this.shown.delete(name); // what it showed before it stopped is out of date
    const process = new ScriptProcess((text) => this.say(`[${name}] ${text}`), (message) => this.show(name, message));
    try {
      const registered = Registered.parse(await process.do({ t: "load", source }, { signal: AbortSignal.timeout(10_000) }));
      // Keys run only its own commands. Otherwise one could press /mode for the user, or run something outside the sandbox.
      const other = registered.keys.find((k) => !registered.commands.some((c) => c.name === k.command.slice(1).split(/\s/)[0]));
      if (other) throw new Error(`the key ${other.key} has to run one of the extension's own commands`);
      for (const t of registered.tools) z.fromJSONSchema(t.input as Parameters<typeof z.fromJSONSchema>[0]); // throws if it can't be checked
      return { process, registered };
    } catch (err) {
      process.end();
      throw err;
    }
  }

  /** Its process. Interrupting one, or a crash, ends the process, so it may have to be started again. */
  private async ready(e: Extension): Promise<ScriptProcess> {
    if (!e.process.alive) e.process = (await this.start(e.name, e.source)).process;
    return e.process;
  }

  /** @param callTool runs a tool for the extension, with the usual checks */
  tools(reserved: string[], callTool: CallTool): Tool[] {
    const names = new Set(reserved.map((n) => n.toLowerCase()));
    return this.list.flatMap((e) =>
      e.registered.tools.filter((t) => !names.has(t.name.toLowerCase())).map((t): Tool => ({
        name: t.name,
        description: t.description,
        schema: z.fromJSONSchema(t.input as Parameters<typeof z.fromJSONSchema>[0]),
        jsonSchema: t.input,
        mainOnly: true,
        action: () => ({ kind: "internal" }), // it can only compute and ask for other tools, which are checked
        preview: (input) => JSON.stringify(input),
        run: async (input, _ws, signal) => asText(await (await this.ready(e)).do({ t: "tool", name: t.name, input }, { signal, callTool })),
      })));
  }

  commands = () => this.list.flatMap((e) => e.registered.commands.map((c) => ({ name: c.name, about: c.about })));

  /** Runs a command. What it returns is shown, or sent to the model if it's { prompt }. */
  async command(name: string, args: string, callTool: CallTool, signal: AbortSignal): Promise<{ text: string; prompt: string | null }> {
    const process = await this.ready(this.list.find((e) => e.registered.commands.some((c) => c.name === name))!);
    const result = await process.do({ t: "command", name, input: args }, { signal, callTool });
    const prompt = result && typeof result === "object" && "prompt" in result ? String(result.prompt) : null;
    return { text: prompt === null ? asText(result) : "", prompt };
  }

  /** Tells the extensions about an event. One that breaks counts as an objection: it may have been there to stop something. */
  async event(name: (typeof HOOK_EVENTS)[number], details: object): Promise<HookResult> {
    let output = "";
    for (const e of this.list.filter((x) => x.registered.events.includes(name))) {
      try {
        const r = z.object({ problem: z.string().nullable(), output: z.string() }).parse(await (await this.ready(e)).do({ t: "event", name, input: details }, { signal: AbortSignal.timeout(30_000) }));
        output += r.output && `${clip(r.output, 20_000)}\n`;
        if (r.problem !== null) return { problem: clip(r.problem, 2000), output: output.trim() };
      } catch (err) {
        return { problem: `the extension ${e.name} failed: ${(err as Error).message}`, output: output.trim() };
      }
    }
    return { problem: null, output: output.trim() };
  }

  close() {
    this.list.forEach((e) => e.process.end());
    this.list = [];
    this.status = [];
    this.shown.clear();
  }
}

export const asText = (value: unknown) => redact(typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value, null, 2));
