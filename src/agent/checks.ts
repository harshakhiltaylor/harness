// The user's own commands to format, lint and test the code, run after the model changed something.
// What they find goes back to the model, so "done" means the checks pass.
import type { Checks } from "../config/settings.ts";
import { runSandboxed } from "../safety/sandbox.ts";
import { clip } from "../safety/text.ts";
import type { Workspace } from "../tools/files/workspace.ts";

export interface CheckResult {
  passed: boolean;
  /** Such as "lint passed, test failed". */
  summary: string;
  /** For the model: what went wrong. */
  problem: string;
}

export interface CommandResult {
  passed: boolean;
  output: string;
}

/** Runs a command the user wrote, in the sandbox. Servers on this computer are allowed, since many tests start one. */
export async function runCheck(command: string, ws: Workspace, signal: AbortSignal, seconds = 600): Promise<CommandResult> {
  const { result: r } = await ws.whileTracking(command, () => runSandboxed(["/bin/bash", "-c", command], { root: ws.root, timeoutMs: seconds * 1000, network: "localhost", signal }));
  return { passed: r.code === 0 && !r.timedOut, output: r.timedOut ? `Stopped after ${seconds} seconds.\n${r.output}` : r.output };
}

/** Formats, then lints, then tests. Stops at the first that fails: what comes after would fail too. */
export async function runChecks(checks: Checks, ws: Workspace, signal: AbortSignal, say: (text: string) => void): Promise<CheckResult | null> {
  const done: string[] = [];
  for (const kind of ["format", "lint", "test"] as const) {
    const command = checks[kind];
    if (!command) continue;
    say(`Checking: ${command}`);
    const { passed, output } = await runCheck(command, ws, signal);
    if (signal.aborted) return null;
    done.push(`${kind} ${passed ? "passed" : "failed"}`);
    if (!passed) return { passed: false, summary: done.join(", "), problem: `\`${command}\` failed:\n${clip(output, 12_000)}` };
  }
  return done.length ? { passed: true, summary: done.join(", "), problem: "" } : null;
}
