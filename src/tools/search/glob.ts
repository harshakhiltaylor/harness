import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isInside, realPath } from "../../safety/paths.ts";
import { tool } from "../tool.ts";

export const GLOB = tool({
  name: "Glob",
  description: "Find files by name pattern, such as src/**/*.ts. Skips node_modules and .git.",
  schema: z.strictObject({
    pattern: z.string().refine((p) => !path.isAbsolute(p) && !p.split("/").includes(".."), "must stay inside the project"),
  }),
  action: () => ({ kind: "read", path: "." }),
  preview: (i) => i.pattern,
  async run(i, ws) {
    const exclude = (name: string) => ["node_modules", ".git"].includes(path.basename(name));
    const found = fs.globSync(i.pattern, { cwd: ws.root, exclude }).sort().filter((name) => {
      try {
        return isInside(ws.root, realPath(ws.root, name)); // links may lead out of the project
      } catch {
        return false;
      }
    });
    const more = found.length > 500 ? `\n[${found.length - 500} more; use a narrower pattern]` : "";
    return found.slice(0, 500).join("\n") + more || "No files matched.";
  },
});
