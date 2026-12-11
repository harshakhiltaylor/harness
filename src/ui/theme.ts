// Colours.
export type ThemeName = "dark" | "light" | "high-contrast" | "plain";
export type Role = "brand" | "plan" | "edits" | "auto" | "user" | "addedLine" | "removedLine" | "accent" | "dim" | "warn" | "error" | "good" | "added" | "removed" | "code" | "bold" | "italic" | "selected";

const BASE = { bold: "1", italic: "3", selected: "7" };
const THEMES: Record<ThemeName, Record<Role, string>> = {
  dark: {
    ...BASE, brand: "38;5;173", accent: "38;5;147", dim: "38;5;245", warn: "38;5;179", error: "38;5;174", good: "38;5;108", code: "38;5;152",
    added: "38;5;114", removed: "38;5;174", addedLine: "48;5;22", removedLine: "48;5;52", user: "48;5;237",
    plan: "38;5;73", edits: "38;5;141", auto: "38;5;179",
  },
  light: {
    ...BASE, brand: "38;5;130", accent: "38;5;61", dim: "38;5;242", warn: "38;5;130", error: "38;5;124", good: "38;5;28", code: "38;5;54",
    added: "38;5;28", removed: "38;5;124", addedLine: "48;5;194", removedLine: "48;5;224", user: "48;5;254",
    plan: "38;5;30", edits: "38;5;91", auto: "38;5;130",
  },
  // Bright colours from the terminal's own palette. Added and removed lines differ in more than red and green.
  "high-contrast": {
    ...BASE, brand: "1;93", accent: "1;96", dim: "97", warn: "1;93", error: "1;91", good: "1;94", code: "96",
    added: "1;94", removed: "1;4;93", addedLine: "1;94", removedLine: "1;4;93", user: "7",
    plan: "1;96", edits: "1;95", auto: "1;93",
  },
  plain: {
    brand: "", accent: "", dim: "", warn: "", error: "", good: "", code: "", added: "", removed: "", addedLine: "", removedLine: "",
    user: "", plan: "", edits: "", auto: "", bold: "", italic: "", selected: "7",
  },
};

export class Theme {
  name: ThemeName;
  constructor(name: ThemeName) {
    this.name = name;
  }

  paint(role: Role, text: string): string {
    const code = THEMES[process.env.NO_COLOR ? "plain" : this.name][role];
    // Each line on its own, so it can be cut or wrapped anywhere.
    return code && text ? text.split("\n").map((l) => l && `\x1b[${code}m${l}\x1b[0m`).join("\n") : text;
  }

  /** Colours a tool preview: lines starting with - and + are changes. */
  change(text: string): string {
    return text.split("\n").map((l) => (/^\s*\d* ?\+( |$)/.test(l) ? this.paint("added", l) : /^\s*\d* ?-( |$)/.test(l) ? this.paint("removed", l) : l)).join("\n");
  }

  diff(text: string): string {
    return text.split("\n").map((l) => (/^(---|\+\+\+)/.test(l) ? this.paint("bold", l) : l.startsWith("@@") ? this.paint("accent", l) : l.startsWith("+") ? this.paint("added", l) : l.startsWith("-") ? this.paint("removed", l) : l)).join("\n");
  }
}
