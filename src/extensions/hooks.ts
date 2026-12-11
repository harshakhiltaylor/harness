// Runs the user's own commands at set moments, with the details as JSON on stdin.
import { spawn } from "node:child_process";
import type { Hook } from "../config/settings.ts";
import { matchCommand } from "../safety/permissions.ts";
import { clip } from "../safety/text.ts";

export interface HookResult {
  /** Why a hook objected: its error text, or a note that it failed. Null if every hook exited cleanly. */
  problem: string | null;
  /** What the hooks printed. */
  output: string;
}

const appliesTo = (hook: Hook, tool?: string) =>
  !hook.tools || !tool || hook.tools.split("|").some((pattern) => matchCommand(pattern.trim(), tool));

/** Runs hooks in order and stops at the first that objects. */
export async function runHooks(hooks: Hook[], payload: Record<string, unknown>, cwd: string): Promise<HookResult> {
  let output = "";
  for (const hook of hooks.filter((h) => appliesTo(h, payload.tool as string | undefined))) {
    const r = await runHook(hook, payload, cwd);
    if (r.problem !== null) return { ...r, output };
    output += r.output;
  }
  return { problem: null, output: output.trim() };
}

function runHook(hook: Hook, payload: unknown, cwd: string): Promise<HookResult> {
  return new Promise((resolve) => {
    const env = hook.pluginRoot ? { ...process.env, PLUGIN_ROOT: hook.pluginRoot } : process.env;
    const child = spawn("/bin/sh", ["-c", hook.command], { cwd, env, stdio: "pipe", timeout: 30_000 });
    let [stdout, stderr] = ["", ""];
    child.stdout.on("data", (d) => (stdout = (stdout + d).slice(0, 20_000)));
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(0, 20_000)));
    child.stdin.on("error", () => {}); // the hook may exit without reading
    const done = (problem: string | null) => resolve({ problem, output: stdout });
    child.on("error", (err) => done(`hook failed to start: ${err.message}`));
    child.on("close", (code) => done(code === 0 ? null : clip(stderr.trim(), 2000) || `hook exited with ${code}`));
    child.stdin.end(JSON.stringify(payload));
  });
}
