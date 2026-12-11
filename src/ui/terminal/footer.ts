// What's below the text box: the mode and status, menus, and the list of shortcuts.
import type { Status } from "../frontend.ts";
import type { Role, Theme } from "../theme.ts";
import { truncate, width } from "./layout.ts";
import { clean } from "./messages.ts";

const MODES: Record<string, [string, Role]> = {
  acceptEdits: ["⏵⏵ accept edits on", "edits"],
  plan: ["⏸ plan mode on", "plan"],
  auto: ["⏵⏵ auto mode on", "auto"],
};

export function footer(theme: Theme, columns: number, s: Status, extra: { vim: string; hint: string; shell: boolean }): string {
  const [name, role] = MODES[s.mode] ?? ["? for shortcuts", "dim" as Role];
  const mode = theme.paint(role, name) + (role === "dim" ? "" : theme.paint("dim", " (shift+tab to cycle)")) + (s.role ? theme.paint("plan", ` · role ${clean(s.role)}`) : "");
  const left = `  ${extra.vim ? theme.paint("dim", `-- ${extra.vim.toUpperCase()} -- `) : ""}${
    extra.hint ? theme.paint("warn", extra.hint) : extra.shell ? theme.paint("error", "! for shell mode") : mode}`;
  const used = `${Math.round((s.contextTokens / s.contextLimit) * 100)}% context used`;
  const place = s.branch ? `${s.project} (${s.branch})` : s.project;
  const parts = [...(s.costUsd ? [`$${s.costUsd.toFixed(2)}`] : []), used, s.model, place].map(clean);
  // The least important parts go first when there isn't room.
  while (parts.length && width(left) + width(parts.join(" · ")) + 3 > columns) parts.pop();
  const right = parts.join(" · ");
  return truncate(left + " ".repeat(Math.max(0, columns - width(left) - width(right) - 1)) + theme.paint("dim", right), columns);
}

const SHORTCUTS = [
  ["! for shell mode", "double tap esc to rewind", "ctrl + o for the full transcript"],
  ["/ for commands", "shift + tab to change mode", "ctrl + t for the to-do list"],
  ["@ for file paths", "alt + enter for a new line", "ctrl + s to set aside the prompt"],
  ["ctrl + r to search prompts", "ctrl + g to use your editor", "alt + p to change model"],
];

export function shortcuts(theme: Theme, columns: number): string[] {
  const across = Math.max(1, Math.min(3, Math.floor((columns - 2) / 34)));
  const cells = Array.from({ length: 3 }, (_, c) => SHORTCUTS.map((r) => r[c]!)).flat();
  const rows = Math.ceil(cells.length / across);
  return Array.from({ length: rows }, (_, r) =>
    theme.paint("dim", `  ${Array.from({ length: across }, (_, c) => (cells[c * rows + r] ?? "").padEnd(34)).join("").trimEnd()}`));
}

export interface MenuItem {
  insert: string;
  label: string;
  about: string;
  /** Pressing Enter also sends it. */
  send: boolean;
}

export function menuLines(theme: Theme, columns: number, items: MenuItem[], selected: number): string[] {
  const size = Math.min(34, Math.max(...items.map((m) => width(m.label))) + 2);
  return items.map((m, i) => {
    const line = truncate(`  ${m.label}${" ".repeat(Math.max(2, size - width(m.label)))}${m.about}`, columns);
    return theme.paint(i === selected ? "accent" : "dim", line);
  });
}
