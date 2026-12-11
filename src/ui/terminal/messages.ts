// How each part of the conversation looks. Everything here only turns text into styled lines.
import path from "node:path";
import type { ToolCall } from "../../agent/types.ts";
import type { Extras } from "../frontend.ts";
import { HOME } from "../../safety/paths.ts";
import { printable } from "../../safety/text.ts";
import type { Role, Theme } from "../theme.ts";
import { truncate, width } from "./layout.ts";

/** Text from a file, tool or model, made safe and free of tabs, whose width depends on position. */
export const clean = (s: string) => printable(s).replaceAll("\t", "    ");

const oneLine = (s: string) => clean(s.replace(/\s+/g, " ").trim());
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const RESULT = "  ⎿  ";
const UNDER = " ".repeat(RESULT.length);

/** Paints a whole row, not only its text. */
const fill = (theme: Theme, role: Role, line: string, columns: number) => theme.paint(role, line + " ".repeat(Math.max(0, columns - width(line))));

export function welcome(theme: Theme, columns: number, about: { model: string; folder: string; notes: string[] }): string[] {
  const inside = Math.min(columns, 76) - 4;
  const folder = about.folder.startsWith(`${HOME}/`) ? `~${about.folder.slice(HOME.length)}` : about.folder;
  const border = (s: string) => theme.paint("brand", s);
  const row = (s = "") => `${border("│")} ${truncate(s, inside)}${" ".repeat(Math.max(0, inside - width(s)))} ${border("│")}`;
  return [
    `${border("╭─")} ${theme.paint("bold", "harness")} ${border(`${"─".repeat(Math.max(0, inside - 9))}─╮`)}`,
    row(),
    row(`${theme.paint("brand", "✻")} ${theme.paint("bold", "Welcome!")}`),
    row(),
    row(`  ${theme.paint("dim", "model ")}  ${clean(about.model)}`),
    row(`  ${theme.paint("dim", "folder")}  ${clean(folder)}`),
    row(),
    row(theme.paint("dim", "  /help for commands · @ to attach a file · ? for shortcuts")),
    ...about.notes.map((n) => row(theme.paint("dim", `  ${clean(n)}`))),
    border(`╰${"─".repeat(inside + 2)}╯`),
  ];
}

export const userMessage = (theme: Theme, columns: number, text: string) =>
  clean(text).split("\n").map((l, i) => fill(theme, "user", `${i ? " " : "❯"} ${l}`, columns));

/** What's shown for a tool's name. */
export function displayName(name: string, preview = ""): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return `${clean(mcp[1]!)} - ${clean(mcp[2]!)} (MCP)`;
  if (name === "Agent") {
    const kind = clean(preview.split(":")[0]!);
    return kind.charAt(0).toUpperCase() + kind.slice(1);
  }
  return ({ Edit: "Update", NotebookEdit: "Update", Grep: "Search", Glob: "Search", Lsp: "Code", WebFetch: "Fetch", WebSearch: "Web search", web_fetch: "Fetch", web_search: "Web search" } as Record<string, string>)[name] ?? clean(name);
}

const MARK: Record<"running" | "ok" | "failed", Role> = { running: "dim", ok: "good", failed: "error" };

/** Such as "⏺ Bash(npm test)". */
export function toolTitle(theme: Theme, columns: number, call: ToolCall, state: keyof typeof MARK, full = false): string[] {
  const lines = (call.name === "Agent" ? call.preview.replace(/^[^:]*: /, "") : call.preview).split("\n").map(clean);
  const isChange = call.name === "Edit" || call.name === "Write";
  const shown = full && !isChange ? lines : lines.slice(0, isChange ? 1 : 2);
  let text = shown.join("\n");
  if (!full && (text.length > columns * 2 || (!isChange && lines.length > 2))) text = `${text.slice(0, columns * 2)}…`;
  const name = `${call.agent ? `${clean(call.agent.label)}: ` : ""}${displayName(call.name, call.preview)}`;
  const [first = "", ...rest] = `(${text})`.split("\n");
  return [`${theme.paint(MARK[state], "⏺")} ${theme.paint("bold", name)}${text ? first : ""}`, ...rest.map((l) => `  ${l}`)];
}

/** A numbered change as written by showChange, coloured. */
export function changeLines(theme: Theme, columns: number, text: string, indent = 0): string[] {
  return clean(text).split("\n").map((line) => {
    const m = /^( *\d* ?)([-+])( [\s\S]*|)$/.exec(line);
    const space = " ".repeat(indent);
    if (!m) return space + theme.paint("dim", line);
    return space + fill(theme, m[2] === "+" ? "addedLine" : "removedLine", line, columns - indent);
  });
}

export interface Outcome {
  ok: boolean;
  output: string;
  /** For subagents. */
  uses?: number;
  ms: number;
}

/** What came of a tool call, in short, or in full for the transcript view. */
export function toolResult(theme: Theme, columns: number, call: ToolCall, { ok, output, uses = 0, ms }: Outcome, full = false): string[] {
  const under = (lines: string[]) => lines.map((l, i) => (i ? UNDER : theme.paint("dim", RESULT)) + l);
  /** The first lines of some output, saying how much more there is. */
  const some = (text: string, most: number, role?: Role) => {
    const lines = clean(text).trimEnd().split("\n");
    const left = lines.length - most;
    const shown = (full || left <= 1 ? lines : lines.slice(0, most)).map((l) => (full ? l : truncate(l, columns - UNDER.length)));
    if (!full && left > 1) shown.push(theme.paint("dim", `… +${left} lines (ctrl+o to expand)`));
    return shown.map((l) => (role && !l.includes("\x1b") ? theme.paint(role, l) : l));
  };
  if (!ok) return under(some(output, 4, "error"));

  const [first = "", ...rest] = output.split("\n");
  const lines = output.trim() ? output.trimEnd().split("\n").filter((l) => !/^\[.*(more lines|more;).*\]$/.test(l)).length : 0;
  const also = rest.join("\n").trim() ? some(rest.join("\n").trim(), 10, "warn") : []; // what hooks and language servers said
  switch (call.name) {
    case "Read":
      return under(full ? some(output, 0) : [`Read ${count(lines, "line")}`]);
    case "Glob": case "Grep": {
      const none = /^No (files matched|matches)\.$/.test(output);
      return under(full ? some(output, 0) : [`Found ${count(none ? 0 : lines, call.name === "Glob" ? "file" : "line")}`]);
    }
    case "Edit": case "Write": {
      const change = call.preview.split("\n").slice(1);
      const of = (mark: string) => change.filter((l) => new RegExp(`^ *\\d* ?\\${mark}( |$)`).test(l)).length;
      const [added, removed] = [of("+"), of("-")];
      const summary = [added && `added ${count(added, "line")}`, removed && `removed ${count(removed, "line")}`].filter(Boolean).join(", ") || clean(first);
      const body = changeLines(theme, columns, change.join("\n"), UNDER.length);
      const most = call.name === "Write" && !removed ? 10 : 40;
      const shown = full || body.length <= most + 1 ? body : [...body.slice(0, most), `${UNDER}${theme.paint("dim", `… +${body.length - most} lines (ctrl+o to expand)`)}`];
      return [...under([summary.charAt(0).toUpperCase() + summary.slice(1)]), ...shown, ...also.map((l) => UNDER + l)];
    }
    case "Bash": {
      const m = /^(?:Exit code (\d+)|(Stopped after [^\n]*))\.\n?([\s\S]*)$/.exec(output);
      if (!m) return under(some(output, 4));
      const body = m[3]!.trim() ? some(m[3]!, 4) : [];
      if (m[1] === "0") return under(body.length ? body : [theme.paint("dim", "(No output)")]);
      return under([theme.paint("error", m[2] ?? `Error: Exit code ${m[1]}`), ...body]);
    }
    case "WebFetch":
      return under(full ? some(output, 0) : [`Received ${count(output.length, "character")}`]);
    case "WebSearch":
      return under(full ? some(output, 0) : [`Found ${count(output.match(/^\d+\. /gm)?.length ?? 0, "result")}`]);
    case "Agent":
      if (output.startsWith("Started in the background")) return under(["Started in the background"]);
      return under(full ? some(output, 0) : [`Done (${count(uses, "tool use")} · ${duration(ms)})`]);
    default:
      return output.trim() ? under(some(output, 3)) : [];
  }
}

export function duration(ms: number): string {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/** What an approval box says about the action. */
export function approval(theme: Theme, columns: number, q: { tool: string; preview: string; reason: string; canAlways: boolean; agent?: string | undefined }) {
  const [first = "", ...rest] = q.preview.split("\n");
  const name = clean(path.basename(first.replace(/ \(every match\)$/, "")));
  const edit = q.tool === "Edit" || q.tool === "Write" || q.tool === "NotebookEdit";
  const heading = { Edit: "Edit file", Write: "Write file", NotebookEdit: "Edit notebook", Bash: "Bash command", Remember: "Save to memory", Schedule: "Schedule a prompt", WebFetch: "Open a web page" }[q.tool]
    ?? `Use ${displayName(q.tool, q.preview)}`;
  const body = q.tool === "Edit" || q.tool === "Write"
    ? [`  ${clean(first)}`, "", ...changeLines(theme, columns, rest.join("\n"), 2)]
    : clean(q.preview).split("\n").map((l) => `  ${l}`);
  return {
    title: heading + (q.agent ? ` (asked by ${clean(q.agent)})` : ""),
    body: [...body, "", `  ${theme.paint(q.canAlways ? "dim" : "warn", oneLine(q.reason))}`],
    question: edit ? `Do you want to make this edit to ${name}?` : "Do you want to proceed?",
    always: edit ? "Yes, allow all edits during this session (shift+tab)"
      : q.tool === "Bash" ? "Yes, and don't ask again for this exact command"
      : q.tool === "WebFetch" ? `Yes, and don't ask again for ${clean(URL.parse(first)?.hostname ?? "this site")}`
      : q.tool.startsWith("mcp__") ? `Yes, and don't ask again for ${displayName(q.tool)}`
      : "Yes, and don't ask again this session",
  };
}

/** What an extension shows above the input. Its name is always there, so it can't pass for the harness. */
export function panelLines(theme: Theme, columns: number, { from, lines }: Extras["panels"][number]): string[] {
  return ["", theme.paint("dim", truncate(`  ▏${clean(from)}`, columns)), ...lines.map((l) => {
    const text = truncate(clean(l.text), columns - 4);
    return `${theme.paint("dim", "  ▏")} ${l.style ? theme.paint(l.style, text) : text}`;
  })];
}
