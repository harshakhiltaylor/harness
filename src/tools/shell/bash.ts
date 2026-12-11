import { z } from "zod";
import { isReadOnly, parseCommand } from "../../safety/commands.ts";
import { runSandboxed } from "../../safety/sandbox.ts";
import { clip } from "../../safety/text.ts";
import { MAX_OUTPUT, tool } from "../tool.ts";

export const BASH = tool({
  name: "Bash",
  description:
    "Run a command with bash in the project folder. Each call starts fresh: cd and variables don't carry over. " +
    "An OS sandbox blocks network access, credential files, and writes outside the project and $TMPDIR. " +
    'Set network to "localhost" for servers and tests that use ports on this computer (bind to 127.0.0.1), or to ' +
    '"internet" when the command needs it; the user is asked. ' +
    "Set background to true for dev servers and other long-running commands, then use Job to check on them. " +
    "Use Read, Edit, Write, Glob and Grep for files instead of shell equivalents.",
  schema: z.strictObject({
    command: z.string().min(1),
    network: z.enum(["localhost", "internet"]).optional(),
    background: z.boolean().optional(),
    timeout_seconds: z.number().int().min(1).max(600).optional().describe("Default 120"),
  }),
  action: (i) => ({ kind: "bash", command: i.command, network: i.network ?? "none" }),
  preview: (i) => `${i.background ? "[background] " : ""}${i.network ? `[${i.network} access] ` : ""}${i.command}`,
  async run(i, ws, signal) {
    if (i.background) {
      const id = ws.jobs.start(i.command, i.network ?? "none", ws.root);
      return `Started as job ${id}.\n${await ws.jobs.read(id, 2, signal)}`; // long enough to see it fail at startup
    }
    const seconds = i.timeout_seconds ?? 120;
    const run = () => runSandboxed(["/bin/bash", "-c", i.command], {
      root: ws.root, timeoutMs: seconds * 1000, network: i.network ?? "none", signal,
    });
    const simple = parseCommand(i.command);
    const { result: r, missed } = simple && isReadOnly(simple) ? { result: await run(), missed: 0 } : await ws.whileTracking(i.command, run);
    const status = r.timedOut ? `Stopped after ${seconds} seconds.` : `Exit code ${r.code}.`;
    const hint = r.code !== 0 && /Operation not permitted|Could not resolve host/.test(r.output)
      ? "\n[This may be the sandbox. Tell the user instead of working around it.]" : "";
    const note = missed ? `\n[${missed} changed file${missed > 1 ? "s" : ""} can't be brought back with /undo]` : "";
    return `${status}\n${clip(r.output, MAX_OUTPUT)}${hint}${note}`;
  },
});
