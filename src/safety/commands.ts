// Reads shell commands well enough to answer two different questions:
//   parseCommand - "is this exactly what it looks like?" Used to ALLOW. Strict:
//                  returns null for anything it doesn't fully understand.
//   fragments    - "could this contain X?" Used to DENY. Loose: over-matches on purpose.
import path from "node:path";
import { HOME, isInside } from "./paths.ts";

export interface SimpleCommand {
  words: string[];
  text: string;
  writesFile: boolean;
  hasGlob: boolean;
}

const KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac",
  "select", "function", "time", "coproc", "[[", "!", "eval", "exec", "source", ".",
]);

export function parseCommand(command: string): SimpleCommand[] | null {
  if (command.length > 10_000 || /[\r\0\x01-\x08\x0b-\x1f\x7f]/.test(command)) return null;
  const out: SimpleCommand[] = [];
  let words: string[] = [];
  let word: string | null = null;
  let start = 0;
  let writesFile = false;
  let hasGlob = false;
  let i = 0;

  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endCommand = (end: number): boolean => {
    endWord();
    const first = words[0];
    if (!first || KEYWORDS.has(first) || /^\w+\+?=/.test(first)) return false;
    out.push({ words, text: command.slice(start, end).trim(), writesFile, hasGlob });
    words = [];
    writesFile = hasGlob = false;
    return true;
  };

  while (i < command.length) {
    const c = command[i]!;
    const rest = command.slice(i);
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return null;
      word = (word ?? "") + command.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      const m = /^"([^"$`\\]*)"/.exec(rest); // no expansions or escapes inside
      if (!m) return null;
      word = (word ?? "") + m[1];
      i += m[0].length;
    } else if (c === "\\") {
      const next = command[i + 1];
      if (!next || next === "\n") return null;
      word = (word ?? "") + next;
      i += 2;
    } else if ("$`(){}<".includes(c) || (c === "#" && word === null)) {
      return null;
    } else if (c === ">" || rest.startsWith("&>")) {
      if (word !== null && /^\d+$/.test(word)) word = null; // the 2 in 2>file
      else endWord();
      const m = /^&?>>?(&\d|[ \t]*([^\s;&|<>()'"$`\\*?[\]{}~]+))/.exec(rest);
      if (!m) return null;
      if (m[2] !== undefined && m[2] !== "/dev/null") writesFile = true;
      i += m[0].length;
    } else if (/^(&&|\|\||\|&|[;|&\n])/.test(rest)) {
      const op = /^(&&|\|\||\|&|[;|&\n])/.exec(rest)![0];
      if (!endCommand(i)) return null;
      i += op.length;
      start = i;
      const tail = command.slice(i).trim();
      if (tail === "") return op === ";" || op === "\n" || op === "&" ? out : null;
    } else if (c === " " || c === "\t") {
      endWord();
      i++;
    } else {
      if ("*?[".includes(c)) hasGlob = true;
      word = (word ?? "") + c;
      i++;
    }
  }
  return endCommand(command.length) ? out : null;
}

const PREFIXES = [
  /^\w+\+?=\S*\s+/, // VAR=value
  /^(then|do|else|elif|if|while|until|!|time|command|builtin|exec|eval|nohup|noglob|sudo|doas|env|setsid)\s+/,
  /^(nice|timeout|xargs|stdbuf|sudo|env|ionice|watch)\s+(-\S+\s+)*(\d+[smhd]?\s+)?/,
  /^(sh|bash|zsh|dash|ksh)\s+(-\w+\s+)*-\w*c\s+/,
];

/** Every piece of the command that might run as a command of its own. */
export function fragments(command: string): string[] {
  const found = new Set<string>();
  for (const text of [command, command.replace(/["'\\]/g, "")]) {
    for (const piece of [text, ...text.split(/&&|\|\||[;|&\n(){}`]/)]) {
      let current = piece.trim().replace(/\s+/g, " ");
      for (let round = 0; current && round < 20; round++) {
        found.add(current);
        found.add(current.replace(/^\S*\/(?=[^\s/]+(\s|$))/, "")); // /bin/rm -> rm
        const before = current;
        current = current.replace(/^\S*\/(?=[^\s/]+(\s|$))/, "");
        for (const prefix of PREFIXES) current = current.replace(prefix, "");
        if (current === before) break;
      }
    }
  }
  return [...found];
}

/** Deletions that would wipe the project, the home folder or a system folder. */
export function criticalRemoval(command: string, root: string): string | null {
  for (const fragment of fragments(command)) {
    const [program, ...args] = fragment.split(" ");
    if (program !== "rm" && program !== "rmdir") continue;
    for (const arg of args.filter((a) => !a.startsWith("-"))) {
      const base = arg.replace(/["']/g, "").replace(/(\/+(\*|\.)?)+$/, "");
      if (/^\$\w*$/.test(base) || ["", "*", ".*", "~"].includes(base)) return arg;
      const target = path.resolve(root, base.replace(/^~(?=\/)/, HOME));
      if (isInside(target, root) || isInside(target, HOME) || path.dirname(target) === "/") return arg;
    }
  }
  return null;
}

const DANGEROUS: [RegExp, string][] = [
  [/^git\b.*\bpush\b.*(\s-\w*f|--force|--mirror|--delete|\s\+)/, "rewrites or deletes remote history"],
  [/^git\b.*\breset\b.*--hard/, "discards uncommitted work"],
  [/^git\b.*\bclean\b/, "deletes untracked files"],
  [/^git\b.*\b(checkout|restore)\b.*\s\.(\s|$)/, "discards uncommitted work"],
  [/^find\b.*\s-(delete|exec|execdir|ok|okdir)\b/, "acts on every file it finds"],
  [/^(sudo|doas|su)\b/, "runs as administrator"],
  [/^(npm|pnpm|yarn|cargo|gem|twine)\b.*\bpublish\b/, "publishes a package"],
  [/^(dd|mkfs\S*|diskutil)\b/, "writes to disks directly"],
];

export function danger(command: string): string | null {
  if (/\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/.test(command)) return "runs a script from the internet";
  for (const fragment of fragments(command)) {
    for (const [pattern, why] of DANGEROUS) if (pattern.test(fragment)) return why;
  }
  return null;
}

const READ_ONLY = new Set([
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "which", "stat", "du", "diff", "grep", "true", "cd",
]);
const READ_ONLY_GIT = new Set(["status", "log", "diff", "show", "rev-parse", "ls-files", "blame"]);

/** True only for commands that read project files and nothing else. */
export function isReadOnly(commands: SimpleCommand[]): boolean {
  const changesFolder = commands.some((c) => c.words[0] === "cd");
  return commands.every(({ words, writesFile, hasGlob }) => {
    const [program, ...args] = words;
    if (writesFile) return false;
    // Paths outside the project need a human, whatever the program.
    if (args.some((a) => /^[/~]|(^|[/=])\.\.(\/|$)|=[/~]|^-.*\//.test(a))) return false;
    if (program === "find") {
      return !hasGlob && !args.some((a) => /^-(exec|ok|delete|fprint|fls|files0)/.test(a));
    }
    if (program === "git") {
      return (
        !changesFolder && !hasGlob && READ_ONLY_GIT.has(args[0] ?? "") &&
        !args.some((a) => /^--(output|ext-diff|textconv|open)/.test(a))
      );
    }
    return READ_ONLY.has(program!);
  });
}
