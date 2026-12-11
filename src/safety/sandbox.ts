// Runs commands under macOS Seatbelt. This is the real boundary: permission
// rules only look at command text, while the kernel enforces this on whatever runs.
import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HOME, NOT_SECRET_PATTERNS, PROTECTED_PATTERNS, READABLE_HOME_PATHS, SECRET_FILE_PATTERNS, SECRET_HOME_PATHS } from "./paths.ts";

const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
const MAX_CAPTURE = 5_000_000;

/** What a command may connect to. "localhost" is for dev servers and tests. */
export type Network = "none" | "localhost" | "internet";

export interface RunOptions {
  root: string;
  timeoutMs: number;
  network?: Network;
  signal?: AbortSignal;
  /** For long-running jobs: drop the oldest output instead of stopping the command. */
  keepLatest?: boolean;
}
export interface Running {
  done: Promise<RunResult>;
  kill(): void;
  /** Output printed since the last call. */
  takeOutput(): string;
}
export interface RunResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

export const sandboxAvailable = () => process.platform === "darwin" && fs.existsSync(SANDBOX_EXEC);

const quote = (s: string) => `"${s.replace(/["\\]/g, "\\$&")}"`;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Seatbelt regexes are case-sensitive but the disk isn't, so match both cases.
const anyCase = (s: string) => s.replace(/[a-z]/gi, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);
const regex = (s: string) => `(regex #"${s.replace(/"/g, '\\"')}")`;

export function buildProfile(root: string, tmp: string, network: Network): string {
  const secretFiles = SECRET_FILE_PATTERNS.map((p) => regex(anyCase(p))).join(" ");
  const notSecret = NOT_SECRET_PATTERNS.map((p) => regex(anyCase(p))).join(" ");
  const secretHome = SECRET_HOME_PATHS.map((p) => `(subpath ${quote(path.join(HOME, p))})`).join(" ");
  const readable = READABLE_HOME_PATHS.map((p) => `(subpath ${quote(path.join(HOME, p))})`).join(" ");
  const protectedFiles = PROTECTED_PATTERNS.map((p) => regex("^" + escapeRegex(root) + anyCase(p))).join(" ");
  const gitDir = regex("^" + escapeRegex(root) + anyCase("(/.*)?/\\.git$"));
  const userFiles = `(require-any (subpath ${quote(HOME)}) (subpath ${quote(root)}))`;

  // Later rules win, so the denials for secrets and protected files come last.
  return `(version 1)
(deny default)
(allow process-exec process-fork)
(allow signal process-info* (target same-sandbox))
(allow sysctl-read)
(allow ipc-posix-sem)
(allow mach-lookup
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.logger")
  (global-name "com.apple.system.notification_center"))
(allow file-read*)
(allow file-ioctl (literal "/dev/null") (literal "/dev/tty"))
(allow file-write* (subpath ${quote(root)}) (subpath ${quote(tmp)}))
(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (subpath "/dev/fd"))
${network === "localhost" ? `(allow network-bind network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))` : ""}
${network === "internet" ? `(allow network* system-socket)
(allow mach-lookup
  (global-name "com.apple.SystemConfiguration.configd")
  (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.networkd"))` : ""}
(deny file-write* ${protectedFiles})
(deny file-write-unlink ${gitDir} (literal ${quote(root)}))
(deny file-read-data file-write* ${secretHome})
(allow file-read-data ${readable})
(deny file-read-data file-write*
  (require-all ${userFiles} (require-any ${secretFiles}) (require-not (require-any ${notSecret}))))
`;
}

/** Drops anything that looks like a credential from the environment commands inherit. NODE_TEST_CONTEXT would make `node --test` skip every test and succeed. */
export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const secret = /key|token|secret|passw|credential|auth|session|cookie|^(anthropic|aws|claude)|_(url|uri|dsn)$/i;
  return Object.fromEntries(Object.entries(env).filter(([name]) => !secret.test(name) && name !== "NODE_TEST_CONTEXT"));
}

const running = new Set<() => void>();
process.on("exit", () => running.forEach((kill) => kill()));

// Stops what is left if the harness itself is killed by force. It gets process groups on stdin, and that ends with the harness.
const WATCH = `while read -r op id; do
  if [ "$op" = + ]; then set -- "$@" "$id"; continue; fi
  left=; for p; do [ "$p" = "$id" ] || left="$left $p"; done; set -- $left
done
for p; do kill -9 -- "-$p"; done 2>/dev/null`;
let watchdog: ChildProcess | null = null;

function tellWatchdog(line: string) {
  if (!watchdog) {
    const started = spawn("/bin/sh", ["-c", WATCH], { cwd: "/", env: { PATH: "/usr/bin:/bin" }, stdio: ["pipe", "ignore", "ignore"], detached: true });
    started.on("error", () => {});
    started.on("exit", () => watchdog === started && (watchdog = null));
    started.stdin!.on("error", () => {});
    started.unref(); // neither keeps the harness from ending
    (started.stdin as unknown as { unref(): void }).unref();
    watchdog = started;
    for (const id of groups) started.stdin!.write(`+ ${id}\n`);
  }
  watchdog.stdin!.write(`${line}\n`);
}
const groups = new Set<number>();

/** Sees to it that a process and all it starts end with the harness. Returns how to stop them now. */
function own(child: ChildProcess): () => void {
  const { pid } = child;
  if (pid === undefined) return () => {}; // it didn't start; "error" says why
  const kill = () => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {} // already gone
  };
  running.add(kill);
  tellWatchdog(`+ ${pid}`);
  groups.add(pid);
  child.on("close", () => {
    running.delete(kill);
    groups.delete(pid);
    tellWatchdog(`- ${pid}`);
  });
  return kill;
}

export const runSandboxed = async (argv: string[], opts: RunOptions) => startSandboxed(argv, opts).done;

export interface Launched {
  child: ChildProcess;
  /** Stops the command and everything it started. */
  kill(): void;
}

/** Starts a command in the sandbox. It's stopped when the harness exits, and its temporary files are removed. */
export function launch(argv: string[], opts: { root: string; network?: Network; stdin?: boolean }): Launched {
  if (!sandboxAvailable()) throw new Error("No OS sandbox on this system, so commands are disabled.");
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "harness-")));
  const profile = buildProfile(opts.root, tmp, opts.network ?? "none");
  const child = spawn(SANDBOX_EXEC, ["-p", profile, ...argv], {
    cwd: opts.root,
    env: { ...cleanEnv(process.env), TMPDIR: tmp, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", PAGER: "cat" },
    stdio: [opts.stdin ? "pipe" : "ignore", "pipe", "pipe"],
    detached: true, // own process group, so a timeout can kill the whole tree
  });
  const kill = own(child);
  // When the main process ends, stop anything it left running in the background.
  child.on("exit", kill);
  const cleanUp = () => fs.rmSync(tmp, { recursive: true, force: true });
  child.on("close", cleanUp);
  child.on("error", cleanUp);
  return { child, kill };
}

/** What a script may do: compute. No files of yours, no network, no other programs; only Node itself can be read. */
export function scriptProfile(node: string): string {
  const yours = [HOME, "/Users", "/Volumes", "/private/tmp", "/private/var/folders", "/private/var/root", "/Library/Keychains", "/private/etc"];
  return `(version 1)
(deny default)
(allow process-exec (literal ${quote(node)}))
(allow signal process-info* (target self))
(allow sysctl-read)
(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center"))
(allow file-read*)
(allow file-write-data (literal "/dev/null"))
(deny file-read-data ${yours.map((p) => `(subpath ${quote(p)})`).join(" ")})
(allow file-read-data (literal ${quote(node)}) (subpath ${quote(path.join(path.dirname(path.dirname(node)), "lib"))}) (literal "/private/etc/ssl/openssl.cnf"))
`;
}

/** Starts Node on a program of ours that runs a script or extension, with pipes to talk to it. */
export function launchScript(program: string): Launched {
  if (!sandboxAvailable()) throw new Error("No OS sandbox on this system, so scripts are disabled.");
  const node = fs.realpathSync.native(process.execPath);
  const argv = ["-p", scriptProfile(node), node, "--max-old-space-size=256", "--disable-warning=ExperimentalWarning", "--input-type=module", "-e", program];
  // Nothing of the user's environment either.
  const child = spawn(SANDBOX_EXEC, argv, { cwd: "/", env: { PATH: "/usr/bin:/bin", NO_COLOR: "1" }, stdio: ["pipe", "pipe", "ignore"], detached: true });
  return { child, kill: own(child) };
}

export function startSandboxed(argv: string[], opts: RunOptions): Running {
  const { child, kill } = launch(argv, opts);
  let chunks: Buffer[] = [];
  let taken = 0;
  let size = 0;
  let timedOut = false;
  const collect = (chunk: Buffer) => {
    size += chunk.length;
    chunks.push(chunk);
    if (size <= MAX_CAPTURE) return;
    if (!opts.keepLatest) return kill();
    const all = Buffer.concat(chunks);
    chunks = [all.subarray(-MAX_CAPTURE / 2)];
    taken = Math.max(0, taken - (all.length - chunks[0]!.length));
    size = chunks[0]!.length;
  };
  child.stdout!.on("data", collect);
  child.stderr!.on("data", collect);
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, opts.timeoutMs);
  opts.signal?.addEventListener("abort", kill, { once: true });
  if (opts.signal?.aborted) kill();

  const done = new Promise<RunResult>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => {
      let output = Buffer.concat(chunks).toString("utf8");
      if (size > MAX_CAPTURE) output += "\n[stopped: the command printed more than 5 MB]";
      resolve({ code, output, timedOut });
    });
  }).finally(() => {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", kill);
  });

  const takeOutput = () => {
    const all = Buffer.concat(chunks);
    const fresh = all.subarray(taken).toString("utf8");
    taken = all.length;
    return fresh;
  };
  return { done, kill, takeOutput };
}
