// What /doctor looks at.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { Claude } from "../models/claude.ts";
import { runSandboxed, sandboxAvailable } from "../safety/sandbox.ts";
import { type App, explain } from "./app.ts";

export async function diagnose(app: App, signal: AbortSignal): Promise<string[]> {
  const { model, root, stateDir, mcp, settings } = app.parts;
  const lines: string[] = [];
  const say = (ok: boolean, name: string, detail: string) => lines.push(`${ok ? "✓" : "✗"} ${name.padEnd(12)}${detail}`);

  say(Number(process.versions.node.split(".")[0]) >= 24, "Node", `${process.versions.node}, needs 24 or later`);

  if (!sandboxAvailable()) say(false, "Sandbox", "only macOS has one the harness can use; Bash, Grep and PDFs are off");
  else {
    const r = await runSandboxed(["/bin/echo", "works"], { root, timeoutMs: 10_000, signal }).catch((err: Error) => ({ output: err.message }));
    say(r.output.trim() === "works", "Sandbox", r.output.trim());
  }

  try {
    if (model instanceof Claude) await model.test(AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    const warnings = await model.prepare();
    say(true, "Model", [`${model.name} can be reached`, ...warnings].join(". "));
  } catch (err) {
    say(false, "Model", `${model.name}: ${explain(err)}`);
  }

  const git = spawnSync("git", ["--version"], { encoding: "utf8" });
  say(git.status === 0, "git", git.status === 0 ? git.stdout.trim() : "not installed; needed for subagents with their own copy");

  const state = fs.statSync(stateDir, { throwIfNoEntry: false });
  if (state) say((state.mode & 0o077) === 0, "Your data", (state.mode & 0o077) === 0 ? `${stateDir} is private to you` : `others on this computer can look in ${stateDir}; run chmod 700 on it`);
  for (const s of mcp.status) say(!/fail|error|couldn't/i.test(s), "MCP", s);
  const open = settings.permissions.allow.filter((r) => r === "Bash" || r === "Edit" || /^Bash\(\*+\)$/.test(r));
  if (open.length) say(false, "Rules", `${open.join(", ")} lets the agent act without asking you`);
  return lines;
}
