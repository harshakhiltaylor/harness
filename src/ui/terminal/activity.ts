// What the agent is doing right now: the spinner, running tools, and the to-do list.
import type { Todo, ToolCall } from "../../agent/types.ts";
import type { Theme } from "../theme.ts";
import { truncate } from "./layout.ts";
import { clean, duration, toolTitle } from "./messages.ts";

const FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const VERBS = ["Working", "Pondering", "Tinkering", "Brewing", "Untangling", "Sketching", "Puzzling", "Assembling", "Simmering", "Mulling"];
export const FRAME_MS = 120;

export interface RunningTool {
  call: ToolCall;
  started: number;
  /** A subagent's own calls. */
  inner: ToolCall[];
}

export class Activity {
  readonly running = new Map<string, RunningTool>();
  todos: Todo[] = [];
  showTodos = true;
  private started = 0;
  private verb = "";
  private received = 0; // characters

  start() {
    this.started = Date.now();
    this.received = 0;
    this.verb = VERBS[Math.floor(Math.random() * VERBS.length)]!;
  }

  get ms() {
    return Date.now() - this.started;
  }

  got(text: string) {
    this.received += text.length;
  }

  tools(theme: Theme, columns: number): string[] {
    const dim = (s: string) => theme.paint("dim", truncate(s, columns));
    return [...this.running.values()].flatMap(({ call, started, inner }) => {
      const lines = ["", ...toolTitle(theme, columns, call, "running").map((l) => truncate(l, columns))];
      const age = Date.now() - started;
      if (call.name === "Agent" || inner.length) {
        const last = inner.slice(-3).map((c) => toolTitle(theme, columns, { ...c, agent: undefined }, "running")[0]!.replace(/^.*?⏺(\x1b\[0m)? /, ""));
        lines.push(...(last.length ? last : [dim("Starting…")]).map((l, i) => truncate(`${i ? "     " : dim("  ⎿  ")}${l}`, columns)));
        if (inner.length > 3) lines.push(dim(`     +${inner.length - 3} more tool uses`));
      } else if (age > 2000) lines.push(dim(`  ⎿  Running… (${duration(age)})`));
      return lines;
    });
  }

  spinner(theme: Theme, columns: number, thinking: string): string[] {
    const now = this.todos.find((t) => t.status === "in_progress");
    const tokens = Math.round(this.received / 4);
    const about = [duration(this.ms), ...(tokens > 50 ? [`↓ ~${tokens < 1000 ? tokens : `${(tokens / 1000).toFixed(1)}k`} tokens`] : []), "esc to interrupt"];
    const frame = FRAMES[Math.floor(Date.now() / FRAME_MS) % FRAMES.length]!;
    const what = thinking ? "Thinking" : now ? clean(now.text.replace(/\s+/g, " ")) : this.verb;
    const lines = ["", truncate(`${theme.paint("brand", `${frame} ${what}…`)} ${theme.paint("dim", `(${about.join(" · ")})`)}`, columns)];
    const thought = thinking.split("\n").filter((l) => l.trim()).at(-1);
    if (thought) lines.push(theme.paint("dim", truncate(`  ⎿  ${clean(thought.trim())}`, columns)));
    return lines;
  }

  todoList(theme: Theme, columns: number): string[] {
    if (!this.showTodos || !this.todos.some((t) => t.status !== "done")) return [];
    // Around the step in progress.
    const at = Math.max(0, this.todos.findIndex((t) => t.status !== "done") - 1);
    const shown = this.todos.slice(at, at + 5);
    const left = this.todos.length - shown.length;
    const lines = shown.map((t, i) => {
      const text = `${{ pending: "◻", in_progress: "◼", done: "✔" }[t.status]} ${clean(t.text.replace(/\s+/g, " "))}`;
      return truncate(`${theme.paint("dim", i ? "     " : "  ⎿  ")}${theme.paint(t.status === "in_progress" ? "bold" : t.status === "done" ? "good" : "dim", text)}`, columns);
    });
    if (left > 0) lines.push(theme.paint("dim", `     … ${left} more`));
    return lines;
  }
}
