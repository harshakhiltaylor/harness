// Workflows: scripts you start by name, which hand out work to subagents and tools in a fixed order.
import fs from "node:fs";
import path from "node:path";
import { STATE_DIR } from "../config/settings.ts";
import { clip, redact } from "../safety/text.ts";
import { listDir, realFile, sources } from "./skills.ts";

export interface Workflow {
  name: string;
  description: string;
  code: string;
}

/** A project's workflows are fine too: they run in the sandbox, and all they can do is ask for tool calls. */
export function loadWorkflows(root: string, stateDir = STATE_DIR): Map<string, Workflow> {
  const workflows = new Map<string, Workflow>();
  for (const source of sources(root, stateDir)) {
    for (const file of listDir(path.join(source.dir, "workflows")).filter((f) => /^[a-z0-9][\w-]{0,63}\.js$/i.test(f))) {
      const name = source.prefix + file.slice(0, -3);
      const real = realFile(source, path.join("workflows", file));
      if (!real || workflows.has(name)) continue;
      const code = fs.readFileSync(real, "utf8");
      const about = /^\s*\/\/\s*(.+)/.exec(code)?.[1] ?? "";
      workflows.set(name, { name, description: clip(redact(about), 300), code });
    }
  }
  return workflows;
}
