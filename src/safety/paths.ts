// Where files may be read and written. Used by the file tools directly and,
// through the same pattern lists, by the OS sandbox profile in sandbox.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOME = fs.realpathSync.native(os.homedir());

// These patterns are used both as JavaScript regexes and inside Seatbelt
// profiles, so they stick to syntax both understand, with no letters in [...].
export const SECRET_FILE_PATTERNS = [
  "/\\.env(\\.[^/]*)?$",
  "/id_(rsa|dsa|ecdsa|ed25519)$",
  "/[^/]*\\.(pem|key|p12|pfx|keystore)$",
  "/(credentials|service-account[^/]*)\\.json$",
  "/\\.claude\\.json[^/]*$",
];
export const NOT_SECRET_PATTERNS = [
  "/\\.env\\.(example|sample|template|dist)$",
  "/cacert\\.pem$", // public CA bundle that many HTTP clients load
];

// Relative to the home directory. A directory entry covers everything in it.
export const SECRET_HOME_PATHS = [
  ".ssh", ".aws", ".gnupg", ".kube", ".docker", ".netrc", ".npmrc", ".pypirc",
  ".git-credentials", ".config/gcloud", ".config/gh", ".config/anthropic",
  ".claude", ".harness",
  ".zsh_history", ".bash_history",
  "Library/Keychains", "Library/Cookies", "Library/Safari", "Library/Messages", "Library/Mail",
  "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox",
];

// Exceptions to the list above. Skills may come with files the agent needs to read.
export const READABLE_HOME_PATHS = [".harness/skills", ".harness/commands", ".harness/plugins"];

// Relative to the workspace. Writing these can make other programs run code
// later, outside the sandbox (git hooks, editor tasks, our own settings).
export const PROTECTED_PATTERNS = [
  "(/.*)?/\\.git/(hooks|config|modules)(/.*)?$",
  "(/.*)?/\\.(harness|claude|vscode|idea|husky|devcontainer)(/.*)?$",
  "(/.*)?/(\\.gitmodules|\\.envrc|\\.mcp\\.json|\\.npmrc|\\.yarnrc|\\.yarnrc\\.yml|\\.pre-commit-config\\.yaml)$",
  "(/.*)?/(\\.zshrc|\\.zshenv|\\.zprofile|\\.bashrc|\\.bash_profile|\\.profile|\\.gitconfig)$",
];

const matches = (patterns: string[], p: string) => patterns.some((s) => new RegExp(s, "i").test(p));

/** True when `child` is `parent` or inside it. Case-insensitive, like the default macOS disk. */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent.toLowerCase(), child.toLowerCase());
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}

/**
 * Absolute path with every symlink resolved. For a path that does not exist yet,
 * resolves the deepest existing parent, so a symlinked folder can't hide the real target.
 */
export function realPath(root: string, input: string): string {
  if (input.includes("\0")) throw new Error("path contains a null byte");
  const expanded = input === "~" || input.startsWith("~/") ? path.join(HOME, input.slice(1)) : input;
  let current = path.resolve(root, expanded);
  const missing: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...missing);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // A dangling symlink "doesn't exist" but writing to it creates its target.
      if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error(`dangling symlink: ${current}`);
      }
      missing.unshift(path.basename(current));
      const parent = path.dirname(current);
      if (parent === current) throw err;
      current = parent;
    }
  }
}

export function isSecret(real: string): boolean {
  const under = (paths: string[]) => paths.some((p) => isInside(path.join(HOME, p), real));
  if (under(SECRET_HOME_PATHS) && !under(READABLE_HOME_PATHS)) return true;
  return matches(SECRET_FILE_PATTERNS, real) && !matches(NOT_SECRET_PATTERNS, real);
}

export function isProtected(root: string, real: string): boolean {
  if (!isInside(root, real)) return false;
  const rel = "/" + path.relative(root, real);
  return /(^|\/)\.git(\/|$)/i.test(rel) || PROTECTED_PATTERNS.some((s) => new RegExp("^" + s, "i").test(rel));
}

/** The folder the agent works in. Refuses folders that are too broad to be a boundary. */
export function openWorkspace(dir: string): string {
  const root = fs.realpathSync.native(dir);
  if (!fs.statSync(root).isDirectory()) throw new Error(`${root} is not a folder`);
  if (isInside(root, HOME) || path.dirname(root) === "/") {
    throw new Error(`${root} is too broad. Start the harness inside a project folder.`);
  }
  if (isSecret(root)) throw new Error(`${root} holds credentials. Start the harness somewhere else.`);
  return root;
}
