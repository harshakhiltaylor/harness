// The simple interface: one question at a time, for terminals that can't do more, and for --print.
import readline from "node:readline/promises";
import type { UI } from "../agent/types.ts";
import { printable } from "../safety/text.ts";
import type { Frontend, Host } from "./frontend.ts";
import { Theme } from "./theme.ts";

const MARKS = { pending: "[ ]", in_progress: "[>]", done: "[x]" };
export const todoLines = (items: { text: string; status: keyof typeof MARKS }[]) => items.map((t) => `${MARKS[t.status]} ${printable(t.text)}`);

const label = (call: { name: string; agent?: { label: string } | undefined }) => printable(call.agent ? `${call.agent.label}: ${call.name}` : call.name);

export function plainFrontend(opts: { interactive: boolean; host: Host; theme: Theme }): Frontend {
  const { theme, host } = opts;
  const complete = (line: string): [string[], string] => {
    const file = /(?:^|\s)@(\S*)$/.exec(line);
    if (file) return [host.files(file[1]!).map((f) => `@${f}`), `@${file[1]}`];
    return [line.startsWith("/") ? host.commands().map((c) => c.name).filter((n) => n.startsWith(line)) : [], line];
  };
  const rl = opts.interactive ? readline.createInterface({ input: process.stdin, output: process.stdout, completer: complete }) : null;
  let interrupt: (() => void) | null = null;
  let closed = false;
  let unfinished = false; // the last answer didn't end its line
  rl?.on("SIGINT", () => (interrupt ? interrupt() : rl.close()));
  rl?.on("close", () => (closed = true));
  process.on("SIGINT", () => (interrupt ? interrupt() : process.exit(130)));
  const question = (text: string, signal?: AbortSignal) => (signal ? rl!.question(text, { signal }) : rl!.question(text));

  // Everything from the model or a tool goes through printable() before it reaches the terminal.
  const ui: UI = {
    text(delta) {
      process.stdout.write(printable(delta));
      if (delta) unfinished = !delta.endsWith("\n");
    },
    progress: (delta) => void process.stderr.write(theme.paint("dim", printable(delta))),
    info: (message) => console.error(`\n${theme.paint("warn", printable(message))}`),
    todos: (items) => console.error(todoLines(items).map((l) => `  ${l}`).join("\n")),
    toolStart: (call) => console.error(`\n${theme.paint("accent", label(call))} ${theme.change(printable(call.preview))}`),
    toolEnd(call, ok, output) {
      const lines = printable(output).trimEnd().split("\n");
      const shown = lines.slice(0, 6).map((l) => `  ${l.slice(0, 160)}`).join("\n");
      const more = lines.length > 6 ? `\n  (${lines.length - 6} more lines)` : "";
      console.error((call.parallel ? `${theme.paint("dim", label(call))}\n` : "") + theme.paint(ok ? "dim" : "error", shown + more));
    },
    async choose({ question: q, detail, options }, signal) {
      if (!rl) return null;
      if (detail) console.log(`\n${printable(detail)}`);
      console.log(`\n${theme.paint("warn", printable(q))}`);
      options.forEach((o, i) => console.log(`  ${i + 1}  ${printable(o)}`));
      try {
        const reply = (await question("Number, or your own answer: ", signal)).trim();
        return /^\d+$/.test(reply) ? (options[Number(reply) - 1] ?? reply) : reply || null;
      } catch {
        return null;
      }
    },
    async ask({ tool, reason, canAlways, agent }, signal) {
      if (!rl) return { answer: "no" };
      const options = canAlways ? "y = yes, a = always this session, n = no" : "y = yes, n = no";
      try {
        const reply = (await question(`${theme.paint("warn", `Allow ${label({ name: tool, agent: agent ? { label: agent } : undefined })}? ${printable(reason)}`)} [${options}] `, signal)).trim();
        if (/^y(es)?$/i.test(reply)) return { answer: "yes" };
        if (canAlways && /^a(lways)?$/i.test(reply)) return { answer: "always" };
        // Anything else is a no, and a longer reply tells the agent why.
        return { answer: "no", note: /^(no?)?$/i.test(reply) ? undefined : reply };
      } catch {
        return { answer: "no", note: "interrupted" };
      }
    },
  };

  return {
    ui,
    theme,
    print: (text) => console.log(text),
    result: (text) => console.log(text),
    welcome: ({ model, folder, notes }) =>
      console.log([`${theme.paint("bold", "harness")} ${theme.paint("dim", `${printable(model)} in ${printable(folder)}. /help for commands.`)}`, ...notes].join("\n")),
    async read(signal) {
      if (!rl || closed) return null;
      const { mode } = host.status();
      try {
        return (await question(`\n${mode === "default" ? "" : `${mode} `}> `, signal)).trim();
      } catch {
        return signal.aborted && !closed ? "" : null; // otherwise Ctrl+C or Ctrl+D at the prompt
      }
    },
    async pick(q, items) {
      items.forEach((item, i) => console.log(`${String(i + 1).padStart(2)}  ${printable(item.replace(/\s+/g, " ")).slice(0, 100)}`));
      const n = Number(await question(`${q} (number, or Enter to cancel): `).catch(() => ""));
      return Number.isInteger(n) && n >= 1 && n <= items.length ? n - 1 : null;
    },
    busy(work) {
      interrupt = work?.interrupt ?? null;
      if (!work && unfinished) process.stdout.write("\n");
      unfinished = false;
    },
    refresh() {},
    toggleVim() {
      throw new Error("Vim keys need the full interface.");
    },
    close: () => rl?.close(),
  };
}
