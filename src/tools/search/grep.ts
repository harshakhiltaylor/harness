import path from "node:path";
import { z } from "zod";
import { runSandboxed } from "../../safety/sandbox.ts";
import { clip } from "../../safety/text.ts";
import { MAX_OUTPUT, tool } from "../tool.ts";

export const GREP = tool({
  name: "Grep",
  description: "Search file contents with an extended regular expression. Returns file:line:text.",
  schema: z.strictObject({
    pattern: z.string().min(1),
    path: z.string().optional().describe("File or folder to search. Defaults to the whole project"),
    include: z.string().optional().describe("Only search files with this name pattern, such as *.ts"),
    ignore_case: z.boolean().optional(),
  }),
  action: (i) => ({ kind: "read", path: i.path ?? "." }),
  preview: (i) => `${i.pattern} in ${i.path ?? "the project"}${i.include ? ` (${i.include})` : ""}`,
  async run(i, ws, signal) {
    const target = path.relative(ws.root, ws.resolve(i.path ?? ".")) || ".";
    const argv = ["/usr/bin/grep", "-rnIEs", "--exclude-dir=.git", "--exclude-dir=node_modules"];
    if (i.ignore_case) argv.push("-i");
    if (i.include) argv.push(`--include=${i.include}`);
    argv.push("-e", i.pattern, "--", target);
    const r = await runSandboxed(argv, { root: ws.root, timeoutMs: 30_000, signal });
    if (r.timedOut) throw new Error("the search took longer than 30 seconds; narrow it");
    return clip(r.output, MAX_OUTPUT) || "No matches.";
  },
});
