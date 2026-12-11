// What the commands and the main loop need from an interface, whichever one is in use.
import type { UI } from "../agent/types.ts";
import type { Theme } from "./theme.ts";

/** Shown in the status line and given to a custom status line command. */
export interface Status {
  mode: string;
  /** Empty for none. */
  role?: string;
  model: string;
  contextTokens: number;
  contextLimit: number;
  costUsd: number;
  project: string;
  branch: string;
}

/** A line as the user typed it, which can be a /command or a !shell command, or text that is only ever a request. */
export type Typed = string | { request: string };

export interface Frontend {
  ui: UI;
  theme: Theme;
  /** Prints text that is already safe. It may be styled. */
  print(text: string): void;
  /** Prints what a command has to say, under the command. */
  result(text: string): void;
  welcome(about: { model: string; folder: string; notes: string[] }): void;
  /** The next thing the user sends, "" if the signal fires first, or null to quit. */
  read(signal: AbortSignal): Promise<Typed | null>;
  /** Lets the user pick from a list. Null if they cancel. */
  pick(question: string, items: string[]): Promise<number | null>;
  /** The user interrupted a request before anything came of it, so they can change it and send it again. */
  takeBack?(line: string): void;
  /** While the agent works: how to interrupt it, and where to send what's typed meanwhile. Null when it's done. */
  busy(work: { interrupt(): void; typed(line: Typed): void } | null): void;
  /** Call when something in the status line may have changed. */
  /** @param extrasOnly only what extensions show changed */
  refresh(extrasOnly?: boolean): void;
  /** Turns vim keys on or off, and says which. Throws if this interface has none. */
  toggleVim(): boolean;
  close(): void;
}

/** What extensions show. All of it has to be cleaned before it reaches a terminal. */
export interface Extras {
  status: { from: string; text: string }[];
  panels: { from: string; lines: { text: string; style?: PanelStyle | undefined }[] }[];
  /** From a key to the command it runs. */
  keys: Record<string, string>;
}
export const PANEL_STYLES = ["good", "warn", "error", "dim", "accent", "bold"] as const;
export type PanelStyle = (typeof PANEL_STYLES)[number];

/** What the interface can ask the program for. */
export interface Host {
  status(): Status;
  extras(): Extras;
  /** Commands that start with the text, with what they do. */
  commands(): { name: string; about: string }[];
  /** Project files whose path contains the text. */
  files(part: string): string[];
  nextMode(): void;
}
